/**
 * Heure de Paris, indépendante du fuseau du serveur.
 *
 * Le conteneur de prod tourne en UTC : `new Date().getHours()` y renvoie l'heure UTC, pas l'heure
 * française. Tout ce qui raisonne en « heure française » (créneaux des crons, heures calmes,
 * fenêtres « depuis midi ») doit passer par ces helpers.
 */

const PARIS_TZ = 'Europe/Paris'

const partsFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: PARIS_TZ,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

export type ParisParts = {
  year: number
  /** 1 à 12 */
  month: number
  day: number
  /** 0 à 23 */
  hour: number
  minute: number
  second: number
}

/** Date et heure murales à Paris pour un instant donné. */
export function getParisParts(date: Date = new Date()): ParisParts {
  const out: Record<string, number> = {}
  for (const part of partsFormatter.formatToParts(date)) {
    if (part.type !== 'literal') out[part.type] = Number(part.value)
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour,
    minute: out.minute,
    second: out.second,
  }
}

/** Décalage Paris − UTC en minutes à cet instant (60 en hiver, 120 en été). */
function parisOffsetMinutes(date: Date): number {
  const p = getParisParts(date)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return Math.round((asUtc - date.getTime()) / 60000)
}

/**
 * Instant UTC correspondant à une heure murale de Paris (month : 1 à 12).
 * Les jours de changement d'heure, une heure inexistante ou doublée renvoie un instant valide voisin.
 */
export function parisWallTimeToUtc(year: number, month: number, day: number, hour: number, minute = 0): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  // 1re passe : décalage estimé à l'instant « heure murale lue comme de l'UTC »
  let ts = wall - parisOffsetMinutes(new Date(wall)) * 60000
  // 2e passe : décalage réel à l'instant estimé (corrige les abords d'un changement d'heure)
  ts = wall - parisOffsetMinutes(new Date(ts)) * 60000
  return new Date(ts)
}
