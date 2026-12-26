import { createAdminClient } from '@/lib/supabase/server'
import {
  CRON_JOBS,
  createCronEngine,
  createSupabaseSlotStore,
  type CronJob,
  type JobOutcome,
} from './internal-cron-core'
import { getParisParts } from './paris-time'

/**
 * Planificateur interne des crons (remplace les workflows GitHub Actions planifiés).
 *
 * Démarré une fois au boot du serveur par `instrumentation.ts`, comme le poller live. Toutes les
 * 30 s, il regarde quels crons sont dus (heure de Paris) et appelle leur route EN LOCAL avec
 * CRON_SECRET : pas de Cloudflare, pas de service externe, pas de règle des 60 jours.
 *
 * - Un créneau est réservé en base avant d'être lancé → jamais deux fois, même pendant un déploiement.
 * - Créneau raté (serveur arrêté) : rattrapé au redémarrage s'il a moins de 6 h, sinon on attend le suivant.
 * - Suivi lisible sans logs : `admin_settings.internal_cron_status` (dernier résultat par cron + battement).
 * - Échec : mail à l'admin via /api/cron/cron-alert (1 par cron et par 24 h, 3 par 24 h au total).
 * - Coupe-circuit : variable d'env INTERNAL_CRON_DISABLED=1.
 */

const TICK_MS = 30_000
const FIRST_TICK_DELAY_MS = 20_000 // laisse le serveur finir de démarrer avant le premier appel local
const CATCH_UP_MS = 6 * 60 * 60 * 1000
const PAUSE_BETWEEN_JOBS_MS = 10_000 // respire entre deux jobs d'une même rafale (quotas externes)
const RETRY_DELAY_MS = 20_000
const HEARTBEAT_MS = 5 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const ALERT_MAX_PER_DAY = 3
const STATUS_KEY = 'internal_cron_status'

// ⚠️ admin_settings est lisible par tout le monde (policy SELECT USING true) : ne JAMAIS y mettre
// de corps de réponse, de message d'erreur détaillé ni de secret. Uniquement des métadonnées.
type JobStatus = {
  slot: string
  startedAt: string
  finishedAt?: string
  ms?: number
  ok?: boolean
  http?: number
  attempts?: number
  error?: string
  alertedAt?: string
}

type CronStatus = {
  bootAt: string
  heartbeatAt: string
  jobs: Record<string, JobStatus>
  /** Horodatages des alertes envoyées sur les dernières 24 h (plafond global). */
  alerts: string[]
}

const log = (message: string) => console.log(`[cron] ${message}`)
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function parisLabel(date: Date): string {
  const p = getParisParts(date)
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}

/** Appelle la route du job sur le serveur local. Ne journalise jamais l'URL (elle peut porter le secret). */
async function callJob(base: string, secret: string, job: CronJob): Promise<JobOutcome> {
  const started = Date.now()
  const maxAttempts = 1 + (job.retries ?? 0)
  let last: JobOutcome = { ok: false, attempts: 0, error: 'non lancé', ms: 0 }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) await sleep(RETRY_DELAY_MS)
    try {
      const url = new URL(job.path, base)
      if (job.secretInQuery) url.searchParams.set('secret', secret)

      const res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${secret}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(job.timeoutSec * 1000),
      })
      const body = await res.text().catch(() => '')
      // Le détail reste dans les logs du conteneur (privés), pas en base
      log(`   ${job.name} → HTTP ${res.status} ${body.replace(/\s+/g, ' ').slice(0, 300)}`)

      if (res.ok) return { ok: true, http: res.status, attempts: attempt, ms: Date.now() - started }
      last = { ok: false, http: res.status, attempts: attempt, error: `HTTP ${res.status}`, ms: Date.now() - started }
      // Seules les erreurs « serveur pas prêt » valent une nouvelle tentative
      if (![502, 503, 504].includes(res.status)) return last
    } catch (e: any) {
      const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError'
      const code = timedOut ? 'timeout' : String(e?.cause?.code || e?.name || 'erreur réseau')
      last = { ok: false, attempts: attempt, error: code.slice(0, 40), ms: Date.now() - started }
      // Timeout : la requête a pu aboutir côté serveur, on ne la rejoue pas
      if (timedOut) return last
    }
  }
  return last
}

export function startInternalCron(): void {
  // `next build` peut exécuter register() dans ses workers : aucun cron ne doit partir de là
  if (process.env.NEXT_PHASE === 'phase-production-build') {
    log('skip — phase de build')
    return
  }
  const disabled = (process.env.INTERNAL_CRON_DISABLED || '').toLowerCase()
  if (disabled === '1' || disabled === 'true') {
    log('skip — INTERNAL_CRON_DISABLED est défini')
    return
  }
  const secret = process.env.CRON_SECRET
  if (!secret) {
    console.error('[cron] CRON_SECRET absent — planificateur NON démarré')
    return
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error('[cron] configuration Supabase absente — planificateur NON démarré')
    return
  }

  const base = process.env.INTERNAL_CRON_BASE_URL || `http://127.0.0.1:${process.env.PORT || 3000}`
  const supabase = createAdminClient()

  const status: CronStatus = {
    bootAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    jobs: {},
    alerts: [],
  }
  let statusLoaded = false
  let lastSavedAt = 0

  /** Reprend l'historique du conteneur précédent (derniers résultats, alertes déjà envoyées). */
  async function loadStatus() {
    const { data, error } = await supabase
      .from('admin_settings')
      .select('setting_value')
      .eq('setting_key', STATUS_KEY)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!data?.setting_value) return
    try {
      const previous = JSON.parse(data.setting_value) as Partial<CronStatus>
      if (previous.jobs && typeof previous.jobs === 'object') status.jobs = { ...previous.jobs, ...status.jobs }
      if (Array.isArray(previous.alerts)) status.alerts = previous.alerts.filter(a => typeof a === 'string')
    } catch {
      // valeur illisible : on repart d'un suivi vide
    }
  }

  async function saveStatus() {
    status.heartbeatAt = new Date().toISOString()
    lastSavedAt = Date.now()
    const { error } = await supabase.from('admin_settings').upsert(
      {
        setting_key: STATUS_KEY,
        setting_value: JSON.stringify(status),
        description: 'Planificateur interne des crons : battement et dernier résultat par cron',
        updated_at: status.heartbeatAt,
      },
      { onConflict: 'setting_key' }
    )
    if (error) log(`⚠️ suivi non enregistré : ${error.message}`)
  }

  /** Prévient l'admin par mail, avec un plafond strict pour ne pas brûler le quota d'envoi. */
  async function maybeAlert(job: CronJob, slot: Date, outcome: JobOutcome) {
    const nowMs = Date.now()
    status.alerts = status.alerts.filter(a => nowMs - Date.parse(a) < DAY_MS)

    const entry = status.jobs[job.name]
    if (entry?.alertedAt && nowMs - Date.parse(entry.alertedAt) < DAY_MS) return
    if (status.alerts.length >= ALERT_MAX_PER_DAY) {
      log(`   alerte non envoyée pour ${job.name} (plafond de ${ALERT_MAX_PER_DAY} par 24 h atteint)`)
      return
    }

    try {
      const res = await fetch(new URL('/api/cron/cron-alert', base), {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        cache: 'no-store',
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({
          job: job.name,
          slot: slot.toISOString(),
          error: outcome.error,
          http: outcome.http,
          attempts: outcome.attempts,
        }),
      })
      if (!res.ok) {
        log(`   alerte non envoyée pour ${job.name} (HTTP ${res.status})`)
        return
      }
      const sentAt = new Date().toISOString()
      status.alerts.push(sentAt)
      if (entry) entry.alertedAt = sentAt
    } catch (e: any) {
      log(`   alerte non envoyée pour ${job.name} (${e?.name || 'erreur'})`)
    }
  }

  const engine = createCronEngine({
    jobs: CRON_JOBS,
    store: createSupabaseSlotStore(supabase),
    catchUpMs: CATCH_UP_MS,
    pauseBetweenJobsMs: PAUSE_BETWEEN_JOBS_MS,
    log,
    runJob: job => callJob(base, secret, job),
    onStart: async (job, slot) => {
      log(`▶ ${job.name} (créneau ${parisLabel(slot)})`)
      status.jobs[job.name] = {
        slot: slot.toISOString(),
        startedAt: new Date().toISOString(),
        alertedAt: status.jobs[job.name]?.alertedAt,
      }
      await saveStatus()
    },
    onResult: async (job, slot, outcome) => {
      const seconds = (outcome.ms / 1000).toFixed(1)
      log(
        outcome.ok
          ? `✅ ${job.name} terminé en ${seconds} s`
          : `❌ ${job.name} en échec (${outcome.error}) après ${outcome.attempts} tentative(s), ${seconds} s`
      )
      status.jobs[job.name] = {
        ...status.jobs[job.name],
        slot: slot.toISOString(),
        finishedAt: new Date().toISOString(),
        ms: outcome.ms,
        ok: outcome.ok,
        http: outcome.http,
        attempts: outcome.attempts,
        error: outcome.error,
      }
      if (!outcome.ok) await maybeAlert(job, slot, outcome)
      await saveStatus()
    },
  })

  /**
   * Tant que le serveur local n'a pas répondu une fois, on ne réserve AUCUN créneau : sinon un
   * processus qui exécute register() sans servir de HTTP (worker de build, serveur pas encore prêt)
   * brûlerait les créneaux sans lancer les jobs. N'importe quelle réponse HTTP suffit (405 ici).
   */
  let serverReachable = false
  let probeFailures = 0
  async function probeServer(): Promise<boolean> {
    try {
      await fetch(new URL('/api/cron/cron-alert', base), {
        method: 'GET',
        cache: 'no-store',
        signal: AbortSignal.timeout(5_000),
      })
      return true
    } catch {
      return false
    }
  }

  const tick = async () => {
    try {
      if (!serverReachable) {
        serverReachable = await probeServer()
        if (!serverReachable) {
          // Un message au 1er échec puis un toutes les 10 min, pour ne pas noyer les logs
          if (probeFailures++ % 20 === 0) log(`en attente : le serveur ne répond pas encore sur ${base}`)
          return
        }
        log(`serveur local joignable sur ${base} — les crons peuvent partir`)
      }
      if (!statusLoaded) {
        try {
          await loadStatus()
          statusLoaded = true
        } catch (e: any) {
          log(`⚠️ suivi précédent illisible pour l'instant (${e?.message || e})`)
        }
      }
      await engine.tick()
      if (Date.now() - lastSavedAt >= HEARTBEAT_MS) await saveStatus()
    } catch (e: any) {
      console.error('[cron] erreur passage:', e?.message || e)
    }
  }

  log(`✅ planificateur interne démarré — ${CRON_JOBS.length} crons, heure de Paris, appels vers ${base}`)
  setTimeout(() => {
    tick()
    setInterval(tick, TICK_MS)
  }, FIRST_TICK_DELAY_MS)
}
