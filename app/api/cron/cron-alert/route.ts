import { NextResponse } from 'next/server'
import { assertCron } from '@/lib/cron-auth'
import { sendEmail } from '@/lib/email'
import { ADMIN_EMAIL } from '@/lib/email/admin-templates'
import { escapeHtml } from '@/lib/email/escape'

/**
 * Alerte admin quand un cron du planificateur interne échoue (lib/internal-cron.ts).
 *
 * Remplace les mails d'échec que GitHub Actions envoyait. Le plafond d'envoi (1 par cron et par
 * 24 h, 3 par 24 h au total) est tenu par le planificateur, qui est le seul appelant.
 *
 * Auth : Bearer CRON_SECRET.
 */
export async function POST(request: Request) {
  const denied = assertCron(request)
  if (denied) return denied

  const body = await request.json().catch(() => null)
  const job = typeof body?.job === 'string' ? body.job.slice(0, 80) : ''
  if (!job) return NextResponse.json({ error: 'job manquant' }, { status: 400 })

  const error = typeof body?.error === 'string' ? body.error.slice(0, 120) : 'inconnue'
  const attempts = Number.isFinite(body?.attempts) ? Number(body.attempts) : 1
  const slotDate = typeof body?.slot === 'string' ? new Date(body.slot) : null
  const slot =
    slotDate && !Number.isNaN(slotDate.getTime())
      ? slotDate.toLocaleString('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short' })
      : 'inconnu'

  const subject = `⚠️ Cron PronoHub en échec : ${job}`
  const text =
    `Le cron « ${job} » a échoué.\n\n` +
    `Créneau : ${slot} (heure de Paris)\n` +
    `Erreur : ${error}\n` +
    `Tentatives : ${attempts}\n\n` +
    `Le détail est dans les logs du conteneur (lignes « [cron] ») et l'état de tous les crons dans ` +
    `admin_settings, clé internal_cron_status.\n` +
    `Au plus une alerte par cron et par 24 h, trois par 24 h au total : d'autres échecs peuvent ne pas être signalés.`
  const html = `
    <div style="font-family: Arial, sans-serif; font-size: 14px; color: #111;">
      <h2 style="margin: 0 0 12px;">Cron en échec : ${escapeHtml(job)}</h2>
      <table style="border-collapse: collapse;">
        <tr><td style="padding: 4px 12px 4px 0; color: #666;">Créneau</td><td>${escapeHtml(slot)} (heure de Paris)</td></tr>
        <tr><td style="padding: 4px 12px 4px 0; color: #666;">Erreur</td><td>${escapeHtml(error)}</td></tr>
        <tr><td style="padding: 4px 12px 4px 0; color: #666;">Tentatives</td><td>${escapeHtml(attempts)}</td></tr>
      </table>
      <p style="margin: 16px 0 0;">Le détail est dans les logs du conteneur (lignes « [cron] ») et l'état de tous les crons dans
      <code>admin_settings</code>, clé <code>internal_cron_status</code>.</p>
      <p style="margin: 8px 0 0; color: #666;">Au plus une alerte par cron et par 24 h, trois par 24 h au total :
      d'autres échecs peuvent ne pas être signalés.</p>
    </div>`

  const result = await sendEmail(ADMIN_EMAIL, subject, html, text)
  if (!result.success) {
    console.error('[CRON-ALERT] envoi impossible:', result.error)
    return NextResponse.json({ success: false }, { status: 502 })
  }
  return NextResponse.json({ success: true })
}
