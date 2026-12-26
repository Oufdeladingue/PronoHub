import type { SupabaseClient } from '@supabase/supabase-js'
import { getParisParts, parisWallTimeToUtc } from './paris-time'

/**
 * Cœur du planificateur interne : liste des crons, calcul des créneaux (heure de Paris),
 * réservation atomique d'un créneau en base et boucle d'exécution.
 *
 * Ce fichier ne dépend ni de Next ni de l'environnement (tout est injecté) : le câblage réel
 * (variables d'env, appels HTTP, timers) est dans `lib/internal-cron.ts`.
 */

export type CronJob = {
  name: string
  /** Route appelée en GET sur le serveur lui-même. */
  path: string
  /** Créneaux quotidiens, en heure de Paris, au format 'HH:MM'. */
  times: string[]
  /** 0 = dimanche … 6 = samedi. Absent = tous les jours. */
  weekday?: number
  timeoutSec: number
  /** Nouvelles tentatives si le serveur est injoignable ou répond 502/503/504 (jamais sur un timeout). */
  retries?: number
  /** La route attend `?secret=` au lieu de l'en-tête Authorization. */
  secretInQuery?: boolean
}

/**
 * Les 13 crons, auparavant déclenchés par GitHub Actions (qui les lançait avec 4 à 9 h de retard
 * et les coupait après 60 jours sans commit). Heures de Paris, été comme hiver.
 *
 * L'ordre compte : à créneau égal, les jobs partent dans l'ordre de cette liste, l'un après l'autre.
 */
export const CRON_JOBS: CronJob[] = [
  // Nuit : synchro des matchs puis finalisation des tournois
  { name: 'update-matches', path: '/api/cron/update-matches?force=true', times: ['01:00', '07:00'], timeoutSec: 200, retries: 2 },
  { name: 'finalize-tournaments', path: '/api/cron/finalize-tournaments', times: ['02:00'], timeoutSec: 200 },
  { name: 'cleanup-pending-tournaments', path: '/api/cron/cleanup-pending-tournaments', times: ['04:30'], timeoutSec: 200, retries: 2 },
  { name: 'cleanup-ghost-accounts', path: '/api/cron/cleanup-ghost-accounts', times: ['05:00'], timeoutSec: 200, retries: 2 },
  // Filet de sécurité hebdomadaire des trophées (ajout seul), le lundi
  { name: 'self-heal-trophies', path: '/api/admin/recompute-trophies?apply=add', times: ['07:30'], weekday: 1, timeoutSec: 280, secretInQuery: true },
  // Matin : recaps, fins de tournoi, puis trophées 15 min après pour laisser les résultats se stabiliser
  { name: 'send-day-recaps', path: '/api/cron/send-day-recaps', times: ['08:00'], timeoutSec: 200 },
  { name: 'send-tournament-end-notifications', path: '/api/cron/send-tournament-end-notifications', times: ['08:00'], timeoutSec: 200 },
  { name: 'check-trophies', path: '/api/cron/check-trophies', times: ['08:15'], timeoutSec: 200 },
  // Rappels : 4 passages, chacun traite un lot (la déduplication notification_logs évite les doublons)
  { name: 'send-reminders', path: '/api/cron/send-reminders', times: ['09:00', '10:00', '11:00', '12:00'], timeoutSec: 200 },
  { name: 'check-new-seasons', path: '/api/cron/check-new-seasons', times: ['09:10'], timeoutSec: 200 },
  { name: 'daily-signups-summary', path: '/api/cron/daily-signups-summary', times: ['12:00', '20:00'], timeoutSec: 200 },
  { name: 'notify-custom-changes', path: '/api/cron/notify-custom-changes', times: ['13:00', '21:00'], timeoutSec: 200 },
  // Classements toutes les 3 h, décalés à la demie pour ne pas enchaîner derrière update-matches
  // (les deux consomment le quota football-data, limité à la minute)
  {
    name: 'sync-standings',
    path: '/api/football/sync-standings',
    times: ['01:30', '04:30', '07:30', '10:30', '13:30', '16:30', '19:30', '22:30'],
    timeoutSec: 150,
    retries: 1,
  },
]

/** Dernier créneau du job déjà passé à l'instant `now` (null si aucun dans les 7 derniers jours). */
export function latestSlot(job: CronJob, now: Date): Date | null {
  const today = getParisParts(now)
  // 'HH:MM' : l'ordre lexicographique est l'ordre chronologique
  const times = [...job.times].sort().reverse()

  for (let back = 0; back <= 7; back++) {
    // Date civile de Paris reculée de `back` jours (Date.UTC normalise les jours négatifs)
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day - back))
    if (job.weekday !== undefined && day.getUTCDay() !== job.weekday) continue

    for (const time of times) {
      const [hour, minute] = time.split(':').map(Number)
      const slot = parisWallTimeToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute)
      if (slot.getTime() <= now.getTime()) return slot
    }
  }
  return null
}

export type DueJob = { job: CronJob; slot: Date }

/**
 * Jobs à lancer maintenant : ceux dont le dernier créneau n'a pas encore été réservé et n'est pas
 * plus vieux que `catchUpMs` (au-delà, on attend le créneau suivant plutôt que de lancer très en retard).
 * Triés par créneau croissant ; à créneau égal, dans l'ordre de la liste.
 */
export function computeDue(
  jobs: CronJob[],
  now: Date,
  lastSlots: Map<string, string | null>,
  catchUpMs: number
): DueJob[] {
  const due: DueJob[] = []
  for (const job of jobs) {
    const slot = latestSlot(job, now)
    if (!slot) continue
    if (now.getTime() - slot.getTime() > catchUpMs) continue
    if (alreadyDone(lastSlots.get(job.name), slot)) continue
    due.push({ job, slot })
  }
  return due.sort((a, b) => a.slot.getTime() - b.slot.getTime())
}

function alreadyDone(last: string | null | undefined, slot: Date): boolean {
  if (!last) return false
  const lastMs = Date.parse(last)
  return !Number.isNaN(lastMs) && lastMs >= slot.getTime()
}

// ---------------------------------------------------------------------------------------------
// Réservation des créneaux (table admin_settings, une ligne par job)
// ---------------------------------------------------------------------------------------------

export const SLOT_KEY_PREFIX = 'internal_cron_slot_'

export interface SlotStore {
  /** Dernier créneau réservé par job (null si jamais réservé). */
  load(names: string[]): Promise<Map<string, string | null>>
  /**
   * Réserve `slotIso` si et seulement si la valeur en base est encore `expected`.
   * 'lost' = une autre instance a écrit entre-temps.
   */
  claim(name: string, expected: string | null, slotIso: string): Promise<'claimed' | 'lost'>
  read(name: string): Promise<string | null>
}

export function createSupabaseSlotStore(supabase: SupabaseClient): SlotStore {
  const table = () => supabase.from('admin_settings')

  return {
    async load(names) {
      const { data, error } = await table()
        .select('setting_key, setting_value')
        .in('setting_key', names.map(n => SLOT_KEY_PREFIX + n))
      if (error) throw new Error(`lecture des créneaux : ${error.message}`)

      const slots = new Map<string, string | null>(names.map(n => [n, null] as [string, string | null]))
      for (const row of data || []) {
        slots.set(String(row.setting_key).slice(SLOT_KEY_PREFIX.length), row.setting_value)
      }
      return slots
    },

    async claim(name, expected, slotIso) {
      const key = SLOT_KEY_PREFIX + name

      if (expected === null) {
        // Première réservation : la contrainte UNIQUE sur setting_key départage deux instances
        const { error } = await table().insert({
          setting_key: key,
          setting_value: slotIso,
          description: `Planificateur interne : dernier créneau lancé pour ${name}`,
        })
        if (!error) return 'claimed'
        if (error.code === '23505') return 'lost'
        throw new Error(`réservation ${name} : ${error.message}`)
      }

      // Compare-and-swap : la mise à jour ne passe que si personne n'a changé la valeur
      const { data, error } = await table()
        .update({ setting_value: slotIso, updated_at: new Date().toISOString() })
        .eq('setting_key', key)
        .eq('setting_value', expected)
        .select('setting_key')
      if (error) throw new Error(`réservation ${name} : ${error.message}`)
      return data && data.length === 1 ? 'claimed' : 'lost'
    },

    async read(name) {
      const { data, error } = await table()
        .select('setting_value')
        .eq('setting_key', SLOT_KEY_PREFIX + name)
        .maybeSingle()
      if (error) throw new Error(`lecture ${name} : ${error.message}`)
      return data?.setting_value ?? null
    },
  }
}

// ---------------------------------------------------------------------------------------------
// Boucle d'exécution
// ---------------------------------------------------------------------------------------------

export type JobOutcome = {
  ok: boolean
  http?: number
  attempts: number
  /** Code court, sans détail sensible : 'HTTP 500', 'timeout', 'ECONNREFUSED'… */
  error?: string
  ms: number
}

export type CronEngineDeps = {
  jobs: CronJob[]
  store: SlotStore
  runJob: (job: CronJob, slot: Date) => Promise<JobOutcome>
  onStart?: (job: CronJob, slot: Date) => Promise<void> | void
  onResult?: (job: CronJob, slot: Date, outcome: JobOutcome) => Promise<void> | void
  log: (message: string) => void
  catchUpMs: number
  pauseBetweenJobsMs: number
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
}

export function createCronEngine(deps: CronEngineDeps) {
  const now = deps.now ?? (() => new Date())
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))

  let lastSlots: Map<string, string | null> | null = null
  let running = false

  /**
   * Réserve le créneau AVANT de lancer le job : un créneau n'est donc lancé qu'une fois, même si
   * deux conteneurs tournent en même temps (déploiement) ou si le serveur redémarre juste après.
   */
  async function claim(name: string, slotIso: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const expected = lastSlots!.get(name) ?? null
      if (alreadyDone(expected, new Date(slotIso))) return false

      if ((await deps.store.claim(name, expected, slotIso)) === 'claimed') {
        lastSlots!.set(name, slotIso)
        return true
      }
      // Quelqu'un d'autre a écrit : on relit la vraie valeur avant de réessayer une fois
      lastSlots!.set(name, await deps.store.read(name))
    }
    return false
  }

  /** Un passage : lance, l'un après l'autre, tous les jobs dus. Renvoie le nombre de jobs lancés. */
  async function tick(): Promise<number> {
    if (running) return 0 // un passage long (job de plusieurs minutes) ne s'empile pas
    running = true
    try {
      if (!lastSlots) lastSlots = await deps.store.load(deps.jobs.map(j => j.name))

      let ran = 0
      for (const due of computeDue(deps.jobs, now(), lastSlots, deps.catchUpMs)) {
        const { job } = due
        // La file a pu prendre du temps : on vise le créneau le plus récent à cet instant
        const slot = latestSlot(job, now()) ?? due.slot
        const slotIso = slot.toISOString()

        let claimed = false
        try {
          claimed = await claim(job.name, slotIso)
        } catch (e: any) {
          // Sans réservation confirmée on ne lance pas : le prochain passage réessaiera
          deps.log(`⚠️ ${job.name} : réservation impossible (${e?.message || e})`)
          continue
        }
        if (!claimed) {
          deps.log(`${job.name} : créneau déjà pris par une autre instance`)
          continue
        }

        if (ran > 0) await sleep(deps.pauseBetweenJobsMs)
        ran++

        await safely(() => deps.onStart?.(job, slot))
        let outcome: JobOutcome
        try {
          outcome = await deps.runJob(job, slot)
        } catch (e: any) {
          outcome = { ok: false, attempts: 1, error: String(e?.message || e).slice(0, 80), ms: 0 }
        }
        await safely(() => deps.onResult?.(job, slot, outcome))
      }
      return ran
    } finally {
      running = false
    }
  }

  async function safely(fn: () => Promise<void> | void | undefined) {
    try {
      await fn()
    } catch (e: any) {
      deps.log(`⚠️ erreur de suivi ignorée : ${e?.message || e}`)
    }
  }

  return { tick }
}
