import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/server'
import { getParisParts } from '@/lib/paris-time'
import { sendMultiTournamentReminderEmail } from '@/lib/email/send'
import { sendPushNotification } from '@/lib/firebase-admin'
import { toAppLocale } from '@/lib/i18n/app-locale'

// Configuration
const BATCH_SIZE = 50 // Nombre d'utilisateurs à traiter par exécution

// Budget temps pour rester sous le timeout de la gateway (erreur 524). Au-delà, on s'arrête
// proprement ; le run suivant (4 crons/jour) traite la suite, la déduplication évite les doublons.
const TIME_BUDGET_MS = 80_000

// Empêche un appel (email/push) qui traîne de bloquer tout le run.
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timeout après ${ms}ms`)), ms)),
  ])
}

// Mettre CRON_ENABLED=true dans les variables d'environnement pour activer
const CRON_ENABLED = process.env.CRON_ENABLED === 'true'

// Type pour un match normalisé (imported ou custom)
interface NormalizedMatch {
  id: string
  matchday: number
  home_team: string
  away_team: string
  home_team_crest: string | null
  away_team_crest: string | null
  utc_date: string
  competition_id: number | null
  custom_competition_id: string | null
}

// Type pour stocker les infos par utilisateur
interface UserMissingMatches {
  user_id: string
  email: string
  username: string
  fcm_token: string | null
  locale: string | null
  tournaments: {
    id: string
    name: string
    slug: string
    competition_name: string
    competition_emblem: string | null
    matches: {
      id: string
      matchday: number
      home_team: string
      away_team: string
      home_team_crest: string | null
      away_team_crest: string | null
      utc_date: string
    }[]
  }[]
}

export async function GET(request: NextRequest) {
  // Vérifier le secret CRON pour sécuriser l'endpoint
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret) {
    console.error('[CRON] CRON_SECRET is not configured')
    return NextResponse.json({ error: 'Server configuration error' }, { status: 500 })
  }

  const authHeader = request.headers.get('authorization')
  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Vérifier si le CRON est activé
  if (!CRON_ENABLED) {
    return NextResponse.json({
      success: true,
      message: 'CRON désactivé (CRON_ENABLED=false)',
      processed: 0,
      skipped: 0
    })
  }

  try {
    const supabase = createAdminClient()
    const now = new Date()
    const parisHour = getParisParts(now).hour
    const startTime = Date.now()

    // Plan Hobby Vercel : 1 exécution/jour à 10h
    // On récupère tous les matchs du jour (de maintenant jusqu'à minuit)
    const endOfDay = new Date(now)
    endOfDay.setHours(23, 59, 59, 999)

    // Mapping des phases knockout vers des matchdays virtuels séquentiels
    // Même logique que la page opposition (app/[tournamentSlug]/opposition/page.tsx)
    const KNOCKOUT_STAGES = ['PLAYOFFS', 'LAST_16', 'QUARTER_FINALS', 'SEMI_FINALS', 'FINAL']
    const STAGE_ORDER: Record<string, number> = {
      'LEAGUE_STAGE': 0,      // matchday reste tel quel (1-8)
      'PLAYOFFS': 8,          // matchday 1->9, matchday 2->10
      'LAST_16': 10,          // matchday 1->11, matchday 2->12
      'QUARTER_FINALS': 12,   // matchday 1->13, matchday 2->14
      'SEMI_FINALS': 14,      // matchday 1->15, matchday 2->16
      'FINAL': 16             // matchday 1->17
    }

    // 1a. Récupérer les matchs IMPORTÉS du jour qui n'ont pas encore commencé
    const { data: importedMatches, error: importedMatchesError } = await supabase
      .from('imported_matches')
      .select('id, competition_id, matchday, stage, home_team_name, away_team_name, home_team_crest, away_team_crest, utc_date, football_data_match_id')
      .gte('utc_date', now.toISOString())
      .lte('utc_date', endOfDay.toISOString())
      .in('status', ['SCHEDULED', 'TIMED'])

    if (importedMatchesError) {
      console.error('Error fetching imported matches:', importedMatchesError)
      return NextResponse.json({ error: 'Erreur récupération matchs importés' }, { status: 500 })
    }

    // Créer une map football_data_match_id → imported match pour cross-référencer avec les matchs custom
    const importedMatchByFdId = new Map<number, (typeof importedMatches)[number]>()
    for (const m of importedMatches || []) {
      if (m.football_data_match_id) {
        importedMatchByFdId.set(m.football_data_match_id, m)
      }
    }

    // 1b. Récupérer les matchs CUSTOM qui référencent les matchs importés du jour
    // On utilise football_data_match_id (clé stable) au lieu de cached_utc_date (cache potentiellement désynchronisé)
    const { data: customMatchdays } = await supabase
      .from('custom_competition_matchdays')
      .select('id, matchday_number, custom_competition_id')

    // Créer une map pour les journées custom
    const customMatchdayMap = new Map<string, { matchday_number: number; custom_competition_id: string }>()
    for (const md of customMatchdays || []) {
      customMatchdayMap.set(md.id, { matchday_number: md.matchday_number, custom_competition_id: md.custom_competition_id })
    }

    const footballDataIds = Array.from(importedMatchByFdId.keys())

    let customMatches: { id: string; custom_matchday_id: string; imported_match_id: string | null; football_data_match_id: number }[] = []
    if (footballDataIds.length > 0) {
      const { data: customMatchesData, error: customMatchesError } = await supabase
        .from('custom_competition_matches')
        .select('id, custom_matchday_id, imported_match_id, football_data_match_id')
        .in('football_data_match_id', footballDataIds)

      if (customMatchesError) {
        console.error('Error fetching custom matches:', customMatchesError)
        return NextResponse.json({ error: 'Erreur récupération matchs custom' }, { status: 500 })
      }
      customMatches = customMatchesData || []
    }

    // Normaliser les matchs importés (avec virtual matchday pour les phases knockout)
    const normalizedImportedMatches: NormalizedMatch[] = (importedMatches || []).map(m => {
      // Pour les phases knockout, calculer un matchday virtuel séquentiel
      // Ex: PLAYOFFS matchday 2 → virtual matchday 10 (8 + 2)
      const isKnockout = m.stage && KNOCKOUT_STAGES.includes(m.stage)
      const virtualMatchday = isKnockout
        ? (STAGE_ORDER[m.stage!] || 8) + (m.matchday || 1)
        : m.matchday

      return {
        id: m.id,
        matchday: virtualMatchday,
        home_team: m.home_team_name,
        away_team: m.away_team_name,
        home_team_crest: m.home_team_crest || null,
        away_team_crest: m.away_team_crest || null,
        utc_date: m.utc_date,
        competition_id: m.competition_id,
        custom_competition_id: null
      }
    })

    // Normaliser les matchs custom en utilisant les données imported_matches (source de vérité)
    const normalizedCustomMatches: NormalizedMatch[] = customMatches
      .filter(m => customMatchdayMap.has(m.custom_matchday_id) && m.football_data_match_id && importedMatchByFdId.has(m.football_data_match_id))
      .map(m => {
        const mdInfo = customMatchdayMap.get(m.custom_matchday_id)!
        const importedMatch = importedMatchByFdId.get(m.football_data_match_id)!
        return {
          id: importedMatch.id, // Toujours utiliser l'ID imported_matches (FK pour predictions)
          matchday: mdInfo.matchday_number,
          home_team: importedMatch.home_team_name,
          away_team: importedMatch.away_team_name,
          home_team_crest: importedMatch.home_team_crest || null,
          away_team_crest: importedMatch.away_team_crest || null,
          utc_date: importedMatch.utc_date,
          competition_id: null,
          custom_competition_id: mdInfo.custom_competition_id
        }
      })

    // Fusionner les matchs
    const allUpcomingMatches = [...normalizedImportedMatches, ...normalizedCustomMatches]

    if (allUpcomingMatches.length === 0) {
      return NextResponse.json({
        success: true,
        message: 'Aucun match dans la fenêtre de rappel',
        processed: 0,
        skipped: 0
      })
    }

    // Log des matchs avec virtual matchday pour debug
    const knockoutMatches = normalizedImportedMatches.filter(m => {
      const original = (importedMatches || []).find(im => im.id === m.id)
      return original?.stage && KNOCKOUT_STAGES.includes(original.stage)
    })
    if (knockoutMatches.length > 0) {
      console.log(`[REMINDERS] ${knockoutMatches.length} matchs knockout détectés (virtual matchday appliqué)`)
      for (const m of knockoutMatches) {
        const original = (importedMatches || []).find(im => im.id === m.id)
        console.log(`  ${m.home_team} vs ${m.away_team} | stage=${original?.stage} | raw_md=${original?.matchday} → virtual_md=${m.matchday}`)
      }
    }
    console.log(`[REMINDERS] ${normalizedImportedMatches.length} matchs importés, ${normalizedCustomMatches.length} matchs custom`)

    // 2a. Récupérer les tournois actifs avec competition_id
    const competitionIds = [...new Set(normalizedImportedMatches.map(m => m.competition_id).filter(Boolean))] as number[]
    const { data: standardTournaments } = await supabase
      .from('tournaments')
      .select('id, name, slug, competition_id, custom_competition_id, competition_name, starting_matchday, ending_matchday')
      .in('competition_id', competitionIds.length > 0 ? competitionIds : [-1])
      .eq('status', 'active')

    // 2b. Récupérer les tournois actifs avec custom_competition_id
    const customCompetitionIds = [...new Set(normalizedCustomMatches.map(m => m.custom_competition_id).filter(Boolean))] as string[]
    const { data: customTournaments } = await supabase
      .from('tournaments')
      .select('id, name, slug, competition_id, custom_competition_id, competition_name, starting_matchday, ending_matchday')
      .in('custom_competition_id', customCompetitionIds.length > 0 ? customCompetitionIds : ['00000000-0000-0000-0000-000000000000'])
      .eq('status', 'active')

    // Type pour les tournois
    type TournamentInfo = {
      id: string
      name: string
      slug: string
      competition_id: number | null
      custom_competition_id: string | null
      competition_name: string | null
      starting_matchday: number | null
      ending_matchday: number | null
    }

    // Fusionner les tournois (éviter les doublons par ID)
    const tournamentMap = new Map<string, TournamentInfo>()
    for (const t of (standardTournaments || []) as TournamentInfo[]) {
      tournamentMap.set(t.id, t)
    }
    for (const t of (customTournaments || []) as TournamentInfo[]) {
      tournamentMap.set(t.id, t)
    }
    const allActiveTournaments = Array.from(tournamentMap.values())

    // Récupérer les noms des compétitions custom si nécessaire
    const customCompNames = new Map<string, string>()
    if (customCompetitionIds.length > 0) {
      const { data: customComps } = await supabase
        .from('custom_competitions')
        .select('id, name')
        .in('id', customCompetitionIds)
      for (const cc of customComps || []) {
        customCompNames.set(cc.id, cc.name)
      }
    }

    // Récupérer les emblèmes des compétitions standard
    const competitionEmblems = new Map<number, string>()
    if (competitionIds.length > 0) {
      const { data: competitions } = await supabase
        .from('competitions')
        .select('id, emblem')
        .in('id', competitionIds)
      for (const comp of competitions || []) {
        if (comp.emblem) {
          competitionEmblems.set(comp.id, comp.emblem)
        }
      }
    }

    // Calculer les matchdays concernés
    const matchdays = [...new Set(allUpcomingMatches.map(m => m.matchday))]

    // Filtrer les tournois qui couvrent les journées concernées
    const relevantTournaments = allActiveTournaments.filter(t => {
      return matchdays.some(md =>
        md >= (t.starting_matchday || 1) && md <= (t.ending_matchday || 999)
      )
    })

    if (relevantTournaments.length === 0) {
      return NextResponse.json({
        success: true,
        message: 'Aucun tournoi actif pour ces matchs',
        processed: 0,
        skipped: 0
      })
    }

    console.log(`[REMINDERS] ${relevantTournaments.length} tournois actifs concernés`)

    // 3. Construire la map des matchs manquants par utilisateur
    const userMissingMap = new Map<string, UserMissingMatches>()

    // Récupérer TOUS les participants de TOUS les tournois en une seule requête
    const tournamentIds = relevantTournaments.map(t => t.id)
    const { data: allParticipants } = await supabase
      .from('tournament_participants')
      .select('tournament_id, user_id, profiles(id, username, email, notification_preferences, fcm_token, locale)')
      .in('tournament_id', tournamentIds)

    if (!allParticipants || allParticipants.length === 0) {
      return NextResponse.json({
        success: true,
        message: 'Aucun participant dans les tournois actifs',
        processed: 0,
        skipped: 0
      })
    }

    // Grouper participants par tournoi
    const participantsByTournament = new Map<string, typeof allParticipants>()
    for (const p of allParticipants) {
      if (!participantsByTournament.has(p.tournament_id)) {
        participantsByTournament.set(p.tournament_id, [])
      }
      participantsByTournament.get(p.tournament_id)!.push(p)
    }

    // Récupérer TOUTES les predictions en une seule requête
    const allMatchIds = allUpcomingMatches.map(m => m.id)
    const { data: allPredictions } = await supabase
      .from('predictions')
      .select('user_id, match_id, tournament_id')
      .in('tournament_id', tournamentIds)
      .in('match_id', allMatchIds)

    // Créer un set global des pronostics (tournament_id:user_id:match_id)
    const predictedSet = new Set(
      (allPredictions || []).map(p => `${p.tournament_id}:${p.user_id}:${p.match_id}`)
    )

    for (const tournament of relevantTournaments) {
      // Matchs concernés pour ce tournoi (supports both standard and custom competitions)
      const tournamentMatches = allUpcomingMatches.filter(m => {
        // Vérifier la journée
        if (m.matchday < (tournament.starting_matchday || 1) || m.matchday > (tournament.ending_matchday || 999)) {
          return false
        }
        // Vérifier la compétition (standard ou custom)
        if (tournament.custom_competition_id) {
          return m.custom_competition_id === tournament.custom_competition_id
        } else {
          return m.competition_id === tournament.competition_id
        }
      })

      if (tournamentMatches.length === 0) continue

      const participants = participantsByTournament.get(tournament.id) || []
      if (participants.length === 0) continue

      // Déterminer le nom de la compétition
      const competitionName = tournament.custom_competition_id
        ? (customCompNames.get(tournament.custom_competition_id) || tournament.competition_name || 'Compétition')
        : (tournament.competition_name || 'Compétition')

      // Filtrer les utilisateurs qui ont activé les rappels (défaut: true si non configuré)
      const eligibleUsers = participants.filter(p => {
        const profile = p.profiles as any
        if (!profile || !profile.email) return false
        const prefs = profile.notification_preferences || {}
        // Par défaut, email_reminder est activé sauf si explicitement désactivé
        return prefs.email_reminder !== false
      })

      // Pour chaque utilisateur éligible, vérifier ses matchs manquants
      for (const participant of eligibleUsers) {
        const profile = participant.profiles as any
        if (!profile?.email) continue

        // Vérifier les heures calmes en heure de Paris : le conteneur tourne en UTC, où le passage
        // de 9h vaut 7h en été et serait écarté à tort
        const currentHour = parisHour
        const quietStart = 22
        const quietEnd = 8
        if (currentHour >= quietStart || currentHour < quietEnd) continue

        // Trouver les matchs non pronostiqués
        const missingMatches = tournamentMatches.filter(m =>
          !predictedSet.has(`${tournament.id}:${profile.id}:${m.id}`)
        )

        if (missingMatches.length === 0) continue

        // Ajouter à la map
        if (!userMissingMap.has(profile.id)) {
          userMissingMap.set(profile.id, {
            user_id: profile.id,
            email: profile.email,
            username: profile.username || 'Joueur',
            fcm_token: profile.fcm_token,
            locale: profile.locale || null,
            tournaments: []
          })
        }

        const userData = userMissingMap.get(profile.id)!
        // Récupérer l'emblème de la compétition
        const competitionEmblem = tournament.competition_id
          ? competitionEmblems.get(tournament.competition_id) || null
          : null

        userData.tournaments.push({
          id: tournament.id,
          name: tournament.name,
          slug: tournament.slug,
          competition_name: competitionName,
          competition_emblem: competitionEmblem,
          matches: missingMatches.map(m => ({
            id: m.id,
            matchday: m.matchday,
            home_team: m.home_team,
            away_team: m.away_team,
            home_team_crest: m.home_team_crest,
            away_team_crest: m.away_team_crest,
            utc_date: m.utc_date
          }))
        })
      }
    }

    // 4. Envoyer UNE notification par utilisateur
    let processed = 0
    let skipped = 0
    const errors: string[] = []

    // Exclure les utilisateurs déjà notifiés aujourd'hui AVANT de découper le batch.
    // Sinon on re-traite/skip toujours les 50 premiers et les suivants ne reçoivent jamais rien.
    const todayStartFilter = new Date(now)
    todayStartFilter.setHours(0, 0, 0, 0)
    const { data: sentTodayLogs } = await supabase
      .from('notification_logs')
      .select('user_id')
      .eq('notification_type', 'reminder')
      .gte('scheduled_at', todayStartFilter.toISOString())
    const alreadyNotified = new Set((sentTodayLogs || []).map(l => l.user_id))

    const pendingUsers = Array.from(userMissingMap.values()).filter(u => !alreadyNotified.has(u.user_id))
    const usersToProcess = pendingUsers.slice(0, BATCH_SIZE)
    let stoppedForTime = false

    for (const userData of usersToProcess) {
      // Respecter le budget temps pour ne pas déclencher un timeout gateway (524)
      if (Date.now() - startTime > TIME_BUDGET_MS) {
        stoppedForTime = true
        console.log(`[REMINDERS] Budget temps atteint (${TIME_BUDGET_MS}ms), arrêt — reste pour le prochain run`)
        break
      }

      const todayStart = new Date(now)
      todayStart.setHours(0, 0, 0, 0)

      // Déterminer le canal à utiliser : push prioritaire si fcm_token, sinon email
      const channel: 'push' | 'email' = userData.fcm_token ? 'push' : 'email'

      // Vérifier si on a déjà envoyé un rappel aujourd'hui pour cet utilisateur sur CE canal
      const { data: existingLog } = await supabase
        .from('notification_logs')
        .select('id')
        .eq('user_id', userData.user_id)
        .eq('notification_type', 'reminder')
        .eq('channel', channel)
        .gte('scheduled_at', todayStart.toISOString())
        .maybeSingle()

      if (existingLog) {
        skipped++
        continue
      }

      // Calculer le total des matchs manquants
      const totalMissingMatches = userData.tournaments.reduce(
        (sum, t) => sum + t.matches.length, 0
      )

      // Trouver la deadline la plus proche
      let earliestDeadline = new Date('2099-12-31')
      for (const tournament of userData.tournaments) {
        for (const match of tournament.matches) {
          const matchDate = new Date(match.utc_date)
          const deadline = new Date(matchDate.getTime() - 30 * 60 * 1000)
          if (deadline < earliestDeadline) {
            earliestDeadline = deadline
          }
        }
      }
      const deadlineStr = earliestDeadline.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' })

      // Créer le log de notification avec le canal
      const { error: logError } = await supabase
        .from('notification_logs')
        .insert({
          user_id: userData.user_id,
          notification_type: 'reminder',
          tournament_id: userData.tournaments[0].id,
          matchday: userData.tournaments[0].matches[0]?.matchday,
          channel, // Nouveau champ
          status: 'pending',
          scheduled_at: now.toISOString()
        })

      if (logError) {
        errors.push(`Log error for ${userData.user_id}: ${logError.message}`)
        continue
      }

      let notificationSent = false

      // Envoyer selon le canal déterminé
      if (channel === 'push') {
        // PUSH NOTIFICATION (prioritaire si l'user a l'app)
        try {
          // Construire le message selon le nombre de tournois
          let title: string
          let body: string

          const loc = (userData as any).locale
          if (userData.tournaments.length === 1) {
            const t = userData.tournaments[0]
            if (loc === 'en') {
              title = `⚽ ${totalMissingMatches} match${totalMissingMatches > 1 ? 'es' : ''} to predict`
              body = `Don't forget your predictions for ${t.name} before ${deadlineStr}!`
            } else if (loc === 'es') {
              title = `⚽ ${totalMissingMatches} partido${totalMissingMatches > 1 ? 's' : ''} por pronosticar`
              body = `No olvides tus pronósticos para ${t.name} antes de las ${deadlineStr}!`
            } else if (loc === 'de') {
              title = `⚽ ${totalMissingMatches} Spiel${totalMissingMatches > 1 ? 'e' : ''} zu tippen`
              body = `Vergiss deine Tipps für ${t.name} nicht vor ${deadlineStr}!`
            } else if (loc === 'it') {
              title = `⚽ ${totalMissingMatches} partit${totalMissingMatches > 1 ? 'e' : 'a'} da pronosticare`
              body = `Non dimenticare i tuoi pronostici per ${t.name} prima delle ${deadlineStr}!`
            } else {
              title = `⚽ ${totalMissingMatches} match${totalMissingMatches > 1 ? 's' : ''} à pronostiquer`
              body = `N'oublie pas tes pronostics pour ${t.name} avant ${deadlineStr} !`
            }
          } else {
            const tournamentNames = userData.tournaments.map(t => t.name).join(', ')
            if (loc === 'en') {
              title = `⚽ ${totalMissingMatches} matches to predict`
              body = `${userData.tournaments.length} tournaments pending: ${tournamentNames}. Deadline: ${deadlineStr}`
            } else if (loc === 'es') {
              title = `⚽ ${totalMissingMatches} partidos por pronosticar`
              body = `${userData.tournaments.length} torneos pendientes: ${tournamentNames}. Límite: ${deadlineStr}`
            } else if (loc === 'de') {
              title = `⚽ ${totalMissingMatches} Spiele zu tippen`
              body = `${userData.tournaments.length} offene Turniere: ${tournamentNames}. Frist: ${deadlineStr}`
            } else if (loc === 'it') {
              title = `⚽ ${totalMissingMatches} partite da pronosticare`
              body = `${userData.tournaments.length} tornei in sospeso: ${tournamentNames}. Scadenza: ${deadlineStr}`
            } else {
              title = `⚽ ${totalMissingMatches} matchs à pronostiquer`
              body = `${userData.tournaments.length} tournois en attente : ${tournamentNames}. Limite : ${deadlineStr}`
            }
          }

          // Construire l'URL de l'image dynamique
          const allMatchesWithTournament = userData.tournaments.flatMap(t =>
            t.matches.map(m => ({ ...m, competition_emblem: t.competition_emblem }))
          )
          allMatchesWithTournament.sort((a, b) => new Date(a.utc_date).getTime() - new Date(b.utc_date).getTime())

          const firstMatch = allMatchesWithTournament[0]
          const firstMatchDate = new Date(firstMatch.utc_date)
          const matchTime = firstMatchDate.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' })
          const deadlineTime = new Date(firstMatchDate.getTime() - 30 * 60 * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' })

          const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://pronohub.club'
          const imageParams = new URLSearchParams({
            home: firstMatch.home_team,
            away: firstMatch.away_team,
            homeLogo: firstMatch.home_team_crest || '',
            awayLogo: firstMatch.away_team_crest || '',
            competitionLogo: firstMatch.competition_emblem || '',
            time: matchTime,
            deadline: deadlineTime,
            otherCount: String(allMatchesWithTournament.length - 1),
            locale: toAppLocale(userData.locale)
          })
          const imageUrl = `${baseUrl}/api/og/reminder?${imageParams.toString()}`

          notificationSent = await withTimeout(sendPushNotification(
            userData.fcm_token!,
            title,
            body,
            {
              type: 'reminder',
              totalMatches: String(totalMissingMatches),
              tournamentsCount: String(userData.tournaments.length),
              clickAction: '/dashboard'
            },
            imageUrl
          ), 15000, 'push')
        } catch (pushError: any) {
          errors.push(`Push error for ${userData.user_id}: ${pushError.message}`)
        }
      } else {
        // EMAIL (fallback si pas d'app)
        // Délai pour respecter le rate limit Resend (2 req/sec max)
        await new Promise(resolve => setTimeout(resolve, 600))

        try {
          const result = await withTimeout(sendMultiTournamentReminderEmail(userData.email, {
            locale: toAppLocale(userData.locale),
            username: userData.username,
            tournaments: userData.tournaments.map(t => ({
              name: t.name,
              slug: t.slug,
              competitionName: t.competition_name,
              competitionEmblem: t.competition_emblem,
              matches: t.matches.map(m => {
                const matchDate = new Date(m.utc_date)
                return {
                  homeTeam: m.home_team,
                  awayTeam: m.away_team,
                  homeTeamCrest: m.home_team_crest,
                  awayTeamCrest: m.away_team_crest,
                  matchDate: matchDate.toLocaleDateString('fr-FR', {
                    weekday: 'long',
                    day: 'numeric',
                    month: 'long',
                    hour: '2-digit',
                    minute: '2-digit',
                    timeZone: 'Europe/Paris'
                  }),
                  deadlineTime: new Date(matchDate.getTime() - 30 * 60 * 1000).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' })
                }
              })
            })),
            defaultPredictionMaxPoints: 1,
            earliestDeadline: deadlineStr
          }), 20000, 'email')
          notificationSent = result.success
          if (!result.success) {
            errors.push(`Email error for ${userData.user_id}: ${result.error}`)
          }
        } catch (emailError: any) {
          errors.push(`Email error for ${userData.user_id}: ${emailError.message}`)
        }
      }

      // Mettre à jour le log
      await supabase
        .from('notification_logs')
        .update({
          status: notificationSent ? 'sent' : 'failed',
          sent_at: notificationSent ? new Date().toISOString() : null,
          error_message: !notificationSent ? `${channel} échoué` : null
        })
        .eq('user_id', userData.user_id)
        .eq('notification_type', 'reminder')
        .eq('channel', channel)
        .gte('scheduled_at', todayStart.toISOString())

      if (notificationSent) {
        processed++
      }
    }

    return NextResponse.json({
      success: true,
      message: stoppedForTime ? 'CRON arrêté (budget temps) — suite au prochain run' : 'CRON exécuté avec succès',
      processed,
      skipped,
      stoppedForTime,
      pendingUsers: pendingUsers.length,
      errors: errors.length > 0 ? errors : undefined,
      matchesFound: allUpcomingMatches.length,
      importedMatchesFound: normalizedImportedMatches.length,
      customMatchesFound: normalizedCustomMatches.length,
      tournamentsFound: relevantTournaments.length,
      usersWithMissingMatches: userMissingMap.size
    })

  } catch (error: any) {
    console.error('CRON error:', error)
    return NextResponse.json({
      success: false,
      error: error.message
    }, { status: 500 })
  }
}
