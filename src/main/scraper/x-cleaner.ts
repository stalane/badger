import puppeteer, { type Browser, type Page, type ElementHandle } from 'puppeteer-core'
import { join } from 'path'
import { mkdirSync, existsSync } from 'fs'
import { sleep, findChrome, loadLog, saveLog } from './utils'
import { injectOverlay, removeOverlay, pollOverlayResult } from './browser-ui'
import type { LogFn, XCleanerOptions, XOperation, XFilters, DeletedEntry, UnlikedEntry, UnfollowedEntry } from './types'
import type { RunSummary } from '../../shared/types'
export type { RunSummary }

// ── New X DOM hooks ───────────────────────────────────────────────────────────
// X's 2026 redesign dropped the old data-testid hooks. Posts are now wrapped in
// a div[role="link"] whose data-href carries the permalink, and every post
// exposes an engagement bar via data-engagement-action. These constants are the
// stable anchors the scraper relies on.

const ENGAGEMENT_LIKE = '[data-engagement-action="like"]'

const BAD_NAV = new Set([
  '', 'home', 'explore', 'notifications', 'messages', 'i', 'settings', 'lists',
  'bookmarks', 'communities', 'premium', 'jobs', 'connect', 'spaces', 'verify',
  'creators', 'search', 'grok', 'chat', 'calls', 'history', 'compose', 'login',
  'signup',
])

// ── Rate-limit guard ──────────────────────────────────────────────────────────
// X throttles bulk deletes with a soft UI message ("Something went wrong. Try
// deleting your post again in a minute.") that is not always a 429. Track that
// alongside real 429s and back off exponentially with jitter instead of
// hammering the endpoint. A small random gap between actions keeps us under the
// per-minute cap in the first place.

interface GuardState { limited: boolean; hits: number }

function newGuard(): GuardState { return { limited: false, hits: 0 } }
function noteLimited(guard: GuardState): void { guard.limited = true }
function noteSuccess(guard: GuardState): void { guard.hits = Math.max(0, guard.hits - 1) }

const RATE_LIMIT_PATTERNS = [
  /try deleting your post again/i,
  /something went wrong.{0,60}try again/i,
  /rate limit/i,
  /too many requests/i,
  /try again (?:in|after) (?:a|few) (?:minute|moment|second)/i,
  /over the daily limit/i,
  /you(?:'re| are) over the limit/i,
]

async function readRateLimitNotice(page: Page): Promise<string | null> {
  try {
    const text = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('[role="alert"], [data-testid="toast"], [aria-live="polite"], [aria-live="assertive"]'))
      return nodes.map(n => ((n as HTMLElement).innerText ?? '').trim()).filter(Boolean).join('\n')
    })
    if (!text) return null
    const hit = RATE_LIMIT_PATTERNS.find(re => re.test(text))
    if (!hit) return null
    return text.split('\n').find(line => hit.test(line)) ?? text
  } catch { return null }
}

async function waitForCooldown(page: Page, guard: GuardState, log: LogFn): Promise<void> {
  guard.limited = false
  guard.hits = Math.min(guard.hits + 1, 6)
  const wait = Math.min(60_000 * 2 ** (guard.hits - 1), 300_000)
  const total = wait + Math.floor(Math.random() * 15_000)
  log(`⏳ Rate limited by X — pausing ${Math.round(total / 1000)}s (backoff level ${guard.hits})…`)
  await sleep(total)
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  await sleep(3000)
  await page.waitForSelector(ENGAGEMENT_LIKE, { timeout: 15000 }).catch(() => {})
}

async function pace(): Promise<void> {
  await sleep(4000 + Math.floor(Math.random() * 4000))
}

// ── Browser setup ─────────────────────────────────────────────────────────────

async function launchBrowser(chromePath: string): Promise<Browser> {
  const executablePath = findChrome()
  if (!executablePath) throw new Error('Chrome not found. Install Google Chrome and retry.')
  return puppeteer.launch({
    executablePath, headless: false, defaultViewport: null,
    userDataDir: chromePath,
    // Long runs wedge X's renderer until evaluate() calls time out at the CDP
    // layer (Runtime.callFunctionOn). Give them 5 min before failing, and see
    // maybeRefresh() below for the DOM-bloat shedding that prevents it.
    protocolTimeout: 300_000,
    ignoreDefaultArgs: ['--enable-automation'],
    args: ['--start-maximized','--no-first-run','--no-default-browser-check','--disable-blink-features=AutomationControlled'],
  })
}

async function setupPage(browser: Browser, guard: GuardState): Promise<Page> {
  const [page] = await browser.pages()
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
  })
  await page.setRequestInterception(true)
  const ALLOWED = ['x.com', 'abs.twimg.com', 'pbs.twimg.com', 'api.x.com', 't.co', 'twitter.com']
  page.on('request', req => {
    if (req.resourceType() === 'document') {
      try {
        const host = new URL(req.url()).hostname
        if (!ALLOWED.some(h => host === h || host.endsWith('.' + h))) { req.abort(); return }
      } catch {}
    }
    req.continue()
  })
  page.on('response', res => {
    if (res.status() !== 429) return
    let host = ''
    try { host = new URL(res.url()).hostname } catch { host = '' }
    if (host === 'x.com' || host.endsWith('.x.com') || host === 'api.twitter.com') guard.limited = true
  })
  return page
}

// ── Login detection ───────────────────────────────────────────────────────────

async function checkLoggedIn(page: Page): Promise<boolean> {
  try {
    return await page.evaluate(() => {
      const url = window.location.href
      // Definitely not logged in if on login/flow pages
      if (url.includes('/login') || url.includes('/i/flow/login')) return false
      // Logged out indicators
      if (document.querySelector('a[href="/login"]')) return false
      if (document.querySelector('[data-testid="loginButton"]')) return false
      const btns = Array.from(document.querySelectorAll('a,button'))
      if (btns.some(el => (el as HTMLElement).innerText?.trim() === 'Sign in')) return false
      // Logged in indicators
      if (document.querySelector('nav a[aria-label="Profile"]')) return true
      if (document.querySelector('[aria-label="Account menu"]')) return true
      if (document.querySelector('[aria-label="Profile"]')) return true
      // On home with no login link = logged in
      if (url.includes('/home')) return true
      return false
    })
  } catch { return false }
}

/**
 * Persistent login wait:
 * - Shows overlay that stays through page navigations (re-injected on each check)
 * - First check immediately, second after 60s, then every 30s
 * - Also responds to user clicking "I'm logged in" button
 * - Never closes the browser
 */
async function waitForLogin(page: Page, log: LogFn): Promise<void> {
  let attempt = 0

  const message = (att: number) => att === 0
    ? "You're not logged in to X.\n\nSign in on this page — the URL may change, that's fine.\nOnce you see your home feed, click I'm logged in."
    : `Still waiting for login (check ${att + 1})…\nAuto-checking every 30s.\n\nOnce you see your home feed, click I'm logged in.`

  while (true) {
    attempt++
    log(`  Waiting for login (check #${attempt})…`)

    // Always re-inject overlay — it may have been lost on navigation
    try {
      await injectOverlay(page, {
        message: message(attempt - 1),
        buttons: [{ label: "I'm logged in ✓", action: 'continue', primary: true }],
      })
    } catch { /* page may be navigating, ignore */ }

    // Poll for up to 60s on first attempt, 30s after
    const waitMs = attempt === 1 ? 60_000 : 30_000
    const deadline = Date.now() + waitMs

    while (Date.now() < deadline) {
      await sleep(2000)

      // Check if user clicked the overlay button
      const result = await pollOverlayResult(page).catch(() => null)
      if (result === 'continue') {
        log('  User clicked "I\'m logged in" — verifying…')
        await sleep(2000)
        if (await checkLoggedIn(page)) { await removeOverlay(page); return }
        log('  Not detected as logged in yet, still waiting…')
        break // re-inject overlay on next loop
      }

      // Auto-detect login (handles URL change on successful login)
      if (await checkLoggedIn(page)) {
        log('  Login detected automatically ✓')
        await removeOverlay(page)
        return
      }

      // Re-inject overlay if it disappeared due to navigation
      const hasOverlay = await page.evaluate(() => !!document.getElementById('__badger_overlay__')).catch(() => false)
      if (!hasOverlay) {
        try {
          await injectOverlay(page, {
            message: message(attempt - 1),
            buttons: [{ label: "I'm logged in ✓", action: 'continue', primary: true }],
          })
        } catch {}
      }
    }

    // After timeout, check once more
    if (await checkLoggedIn(page)) { await removeOverlay(page); return }
  }
}

// ── Username detection ────────────────────────────────────────────────────────

async function detectUsername(page: Page, log: LogFn): Promise<string | null> {
  // Navigate to home to get the sidebar rendered
  const currentUrl = page.url()
  if (!currentUrl.includes('x.com/home')) {
    log('  Navigating to home for username detection…')
    await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: 30000 })
  }
  // Wait up to 8s for React to render the sidebar
  await sleep(3000)

  // Strategy 1: the sidebar Profile link carries aria-label="Profile"
  const profileSelectors = [
    'nav a[aria-label="Profile"]',
    'a[aria-label="Profile"]',
  ]
  for (const sel of profileSelectors) {
    try {
      await page.waitForSelector(sel, { timeout: 5000 })
      const handle = await page.evaluate(s => {
        const el = document.querySelector(s) as HTMLAnchorElement | null
        const href = el?.getAttribute('href') ?? ''
        // href is like "/username" — strip leading slash and query string
        return href.replace('/', '').split('?')[0].split('/')[0] || null
      }, sel)
      if (handle && !BAD_NAV.has(handle)) {
        log(`  Username via ${sel}: @${handle}`)
        return handle
      }
    } catch {}
  }

  // Strategy 2: any nav link whose href looks like a profile path
  const fromNav = await page.evaluate((badArr) => {
    const nav = document.querySelector('nav') ?? document.querySelector('[role="navigation"]')
    if (!nav) return null
    const bad = new Set(badArr)
    const links = Array.from(nav.querySelectorAll('a[href]')) as HTMLAnchorElement[]
    for (const a of links) {
      const parts = (a.getAttribute('href') ?? '').split('/').filter(Boolean)
      if (parts.length === 1 && !bad.has(parts[0]) && /^[A-Za-z0-9_]{1,50}$/.test(parts[0]))
        return parts[0]
    }
    return null
  }, Array.from(BAD_NAV))
  if (fromNav) { log(`  Username via nav scan: @${fromNav}`); return fromNav }

  // Strategy 3: read the Profile link's href directly
  try {
    const profileLink = await page.$('a[aria-label="Profile"]')
    if (profileLink) {
      const href = await page.evaluate(el => (el as HTMLAnchorElement).getAttribute('href'), profileLink)
      const username = href?.replace('/', '').split('?')[0]
      if (username && username.length > 0) { log(`  Username via aria-label Profile: @${username}`); return username }
    }
  } catch {}

  // Strategy 4: account menu button — contains screen_name in DOM
  const fromSwitcher = await page.evaluate(() => {
    const btn = document.querySelector('[aria-label="Account menu"]')
    if (!btn) return null
    // The switcher often has the @handle as text inside
    const text = (btn as HTMLElement).innerText ?? ''
    const match = text.match(/@([A-Za-z0-9_]+)/)
    return match ? match[1] : null
  })
  if (fromSwitcher) { log(`  Username via account switcher: @${fromSwitcher}`); return fromSwitcher }

  // Strategy 5: look in page source for screen_name JSON blob
  const fromBlob = await page.evaluate(() => {
    const scripts = Array.from(document.querySelectorAll('script'))
    for (const s of scripts) {
      const t = s.textContent ?? ''
      const m = t.match(/"screen_name":"([A-Za-z0-9_]+)"/)
      if (m) return m[1]
    }
    return null
  })
  if (fromBlob) { log(`  Username via script blob: @${fromBlob}`); return fromBlob }

  return null
}

// ── Filter evaluation ─────────────────────────────────────────────────────────

interface TweetMeta {
  text: string; tweetId: string|null; postedAt: string|null
  likes: number; replyCount: number; isPinned: boolean; isRepost: boolean
  repliedToHandle: string|null; repliedToUrl: string|null
}

async function extractMeta(page: Page, el: ElementHandle<Element>): Promise<TweetMeta> {
  return page.evaluate((node) => {
    const art = node as HTMLElement
    const row = art.closest('div[role="link"][data-href*="/status/"]')
    const href = row?.getAttribute('data-href') ?? ''
    const hm = href.match(/^\/([^/]+)\/status\/(\d+)/)
    const author = hm ? hm[1].toLowerCase() : null
    const tweetId = hm ? hm[2] : null

    // X dropped <time datetime>; the snowflake id encodes creation time.
    let postedAt: string | null = null
    if (tweetId) {
      try {
        const ms = Number(BigInt(tweetId) >> BigInt(22)) + 1288834974657
        postedAt = new Date(ms).toISOString()
      } catch {}
    }

    // Post text: the article's own pre-wrapped text, excluding quoted children.
    const ownText = (Array.from(art.querySelectorAll('.whitespace-pre-wrap')) as HTMLElement[])
      .find(t => t.closest('article') === art)
    const text = (ownText?.innerText ?? '').trim()

    // Context header carries "Pinned" / "You reposted".
    const header = (Array.from(art.children) as HTMLElement[])
      .find(c => /(^|\s)text-subtext2(\s|$)/.test(c.className || ''))
    const ctx = header?.innerText?.trim() ?? ''
    const isPinned = /(^|\n)Pinned(\n|$)/.test(ctx)

    const parse = (label: string | null): number => {
      const m = (label ?? '').match(/([\d,]+(?:\.\d+)?)\s*([KM]?)/)
      if (!m) return 0
      const n = parseFloat(m[1].replace(/,/g, ''))
      if (m[2] === 'K') return Math.round(n * 1_000)
      if (m[2] === 'M') return Math.round(n * 1_000_000)
      return n
    }
    const likeEl  = art.querySelector('[data-engagement-action="like"] button, [data-engagement-action="like"] a')
    const replyEl = art.querySelector('[data-engagement-action="reply"] button, [data-engagement-action="reply"] a')
    const rtEl    = art.querySelector('[data-engagement-action="retweet"] button')
    const likes       = parse(likeEl?.getAttribute('aria-label'))
    const replyCount  = parse(replyEl?.getAttribute('aria-label'))
    const rtLabel     = rtEl?.getAttribute('aria-label') ?? ''
    const isRepost    = rtEl?.getAttribute('aria-pressed') === 'true' || /Reposted\s*$/i.test(rtLabel)

    // Reply target: "Replying to @handle".
    let repliedToHandle: string | null = null
    const replyCtx = (Array.from(art.querySelectorAll('div')) as HTMLElement[])
      .find(d => d.closest('article') === art && /^Replying to\b/.test((d.textContent ?? '').trim()))
    const target = replyCtx?.querySelector('a[href]')
    if (target) {
      const h = target.getAttribute('href')?.split('/').filter(Boolean)[0]
      if (h) repliedToHandle = h
    }

    // Parent post of a reply: walk up to the thread container and find a
    // status link from a different author (best effort).
    let repliedToUrl: string | null = null
    if (!isRepost) {
      let parent = art.parentElement
      for (let i = 0; i < 8 && parent; i++) {
        const link = (Array.from(parent.querySelectorAll('article a[href*="/status/"]')) as HTMLAnchorElement[])
          .find(l => {
            const lh = l.getAttribute('href')?.split('/')[1]?.toLowerCase()
            return !!lh && lh !== author
          })
        if (link) { repliedToUrl = 'https://x.com' + link.getAttribute('href'); break }
        parent = parent.parentElement
      }
    }

    return { text, tweetId, postedAt, likes, replyCount, isPinned, isRepost, repliedToHandle, repliedToUrl }
  }, el) as Promise<TweetMeta>
}

function passesFilters(meta: TweetMeta, filters: XFilters, tab: XOperation): boolean {
  if (filters.skipPinned && meta.isPinned) return false
  if (meta.postedAt) {
    const d = meta.postedAt.slice(0, 10)
    if (filters.dateFrom && d < filters.dateFrom) return false
    if (filters.dateTo   && d > filters.dateTo)   return false
  }
  if (filters.keywords?.length) {
    const lower = meta.text.toLowerCase()
    if (!filters.keywords.every(kw => lower.includes(kw.toLowerCase()))) return false
  }
  if (tab === 'replies') {
    // Fail closed: if we were asked to target one post but cannot confirm the
    // parent, skip rather than risk deleting the wrong reply.
    if (filters.replyToPostUrl) {
      const n = (u: string) => u.replace(/\/$/, '').toLowerCase()
      if (!meta.repliedToUrl || !n(meta.repliedToUrl).includes(n(filters.replyToPostUrl))) return false
    }
    if (filters.replyToUser) {
      if (meta.repliedToHandle?.toLowerCase() !== filters.replyToUser.replace('@','').toLowerCase()) return false
    }
  }
  if (filters.maxLikes   !== undefined && meta.likes      >= filters.maxLikes)   return false
  if (filters.maxReplies !== undefined && meta.replyCount >= filters.maxReplies) return false
  return true
}

// ── Tweet finder ──────────────────────────────────────────────────────────────

interface PostInfo { tweetId: string|null; author: string|null; isRepost: boolean }
interface OwnPost  { article: ElementHandle<Element>; info: PostInfo }

async function findOwnPost(page: Page, handle: string): Promise<OwnPost | null> {
  const bars = await page.$$(ENGAGEMENT_LIKE)
  for (const bar of bars) {
    const info = await bar.evaluate((el, h) => {
      const row = (el as Element).closest('div[role="link"][data-href*="/status/"]')
      if (!row) return null
      const m = (row.getAttribute('data-href') ?? '').match(/^\/([^/]+)\/status\/(\d+)/)
      if (!m) return null
      const author = m[1].toLowerCase()
      const rt = row.querySelector('[data-engagement-action="retweet"] button') as HTMLElement | null
      const isRepost = rt?.getAttribute('aria-pressed') === 'true' || /Reposted\s*$/i.test(rt?.getAttribute('aria-label') ?? '')
      if (author === h || isRepost) return { tweetId: m[2], author, isRepost }
      return null
    }, handle) as PostInfo | null
    if (info) {
      const artHandle = await bar.evaluateHandle(el => (el as Element).closest('article'))
      const art = artHandle.asElement()
      if (art) return { article: art, info }
      await artHandle.dispose()
    }
  }
  return null
}

async function clickMenuItem(page: Page, kind: 'delete' | 'undoRepost'): Promise<boolean> {
  try { await page.waitForSelector('[role="menuitem"]', { timeout: 3000 }) } catch { return false }
  return page.evaluate((k) => {
    const items = Array.from(document.querySelectorAll('[role="menuitem"]')) as HTMLElement[]
    const item = items.find(i => {
      const t = (i.innerText ?? '').trim().toLowerCase()
      return k === 'delete' ? t === 'delete' : t.includes('undo repost')
    })
    if (!item) return false
    item.click()
    return true
  }, kind)
}

async function confirmDelete(page: Page): Promise<void> {
  try {
    await page.waitForSelector('[role="dialog"]', { timeout: 3000 })
    await page.evaluate(() => {
      const dlg = document.querySelector('[role="dialog"]')
      if (!dlg) return
      const btn = (Array.from(dlg.querySelectorAll('button')) as HTMLElement[])
        .find(b => (b.innerText ?? '').trim().toLowerCase() === 'delete')
      btn?.click()
    })
  } catch {}
}

interface DeleteOutcome { status: 'gone' | 'limited' | 'unknown'; notice: string | null }

async function waitForDeleteOutcome(page: Page, meta: TweetMeta): Promise<DeleteOutcome> {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const gone = await page.evaluate((id, txt) => {
      if (id) return !document.querySelector(`div[role="link"][data-href$="/status/${id}"]`)
      return !Array.from(document.querySelectorAll('.whitespace-pre-wrap')).some(el => (el as HTMLElement).innerText?.trim() === txt)
    }, meta.tweetId, meta.text).catch(() => false)
    if (gone) return { status: 'gone', notice: null }
    const notice = await readRateLimitNotice(page)
    if (notice) return { status: 'limited', notice }
    await sleep(400)
  }
  return { status: 'unknown', notice: null }
}

// Long X sessions accumulate DOM/listeners until the renderer stops answering
// CDP evaluate() calls (Runtime.callFunctionOn timeout). Reload every 150
// successful ops to shed the bloat before that happens.
async function maybeRefresh(page: Page, count: number, log: LogFn): Promise<void> {
  if (count === 0 || count % 150 !== 0) return
  log('🔄 Refreshing page to shed DOM bloat…')
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 })
  await sleep(3000)
  try { await page.waitForSelector(ENGAGEMENT_LIKE, { timeout: 12000 }) } catch {}
}

// ── Delete posts ──────────────────────────────────────────────────────────────

async function deletePosts(
  page: Page, profileUrl: string, tab: XOperation,
  logFile: string, guard: GuardState, handle: string,
  deleteLimit: number, appendMode: boolean, filters: XFilters, log: LogFn,
): Promise<number> {
  const tabUrls: Record<string, string> = {
    posts: profileUrl, reposts: `${profileUrl}/reposts`, replies: `${profileUrl}/with_replies`,
    media: `${profileUrl}/media`, highlights: `${profileUrl}/highlights`,
  }
  const entries = loadLog<DeletedEntry>(logFile, appendMode)
  let count = entries.length, emptyScrolls = 0, skippedStreak = 0, failStreak = 0
  let lastId: string|null = null, sameIdStreak = 0

  log(`\nNavigating to ${tab} tab…`)
  await page.goto(tabUrls[tab], { waitUntil: 'domcontentloaded', timeout: 30000 })
  try { await page.waitForSelector(ENGAGEMENT_LIKE, { timeout: 12000 }) }
  catch { log(`No ${tab} found — skipping.`); return count - entries.length }

  // X removed the Highlights tab; /highlights now serves the posts timeline.
  // Refuse rather than delete regular posts under a highlights log.
  if (tab === 'highlights') {
    const onHighlights = await page.evaluate(() => {
      const active = document.querySelector('a[data-status="active"][aria-current="page"]')
      return (active?.getAttribute('href') ?? '').endsWith('/highlights')
    })
    if (!onHighlights) { log('Highlights are no longer offered by X — skipping.'); return 0 }
  }
  log(`Starting ${tab} deletion…\n`)

  while (count < deleteLimit) {
    if (guard.limited) { await waitForCooldown(page, guard, log); continue }
    const post = await findOwnPost(page, handle)
    if (!post) {
      await page.evaluate(() => window.scrollBy(0, 500)); emptyScrolls++
      if (emptyScrolls > 9) { log(`No more ${tab}.`); break }
      await sleep(3000); continue
    }
    emptyScrolls = 0
    const meta = await extractMeta(page, post.article)
    const hasFilters = Object.values(filters).some(v => v !== undefined && (Array.isArray(v) ? v.length > 0 : true))
    if (hasFilters && !passesFilters(meta, filters, tab)) {
      log(`  ⏭  Skipped: "${meta.text.substring(0, 60)}"`)
      await page.evaluate(() => window.scrollBy(0, 300)); skippedStreak++
      if (skippedStreak > 40) { log('Too many consecutive skips — stopping.'); break }
      await sleep(600); continue
    }
    skippedStreak = 0

    if (post.info.isRepost) {
      let undone = false
      for (let retry = 0; retry < 3; retry++) {
        try {
          const fresh = await findOwnPost(page, handle); if (!fresh) break
          const rt = await fresh.article.$('[data-engagement-action="retweet"] button'); if (!rt) break
          await rt.click()
          if (!(await clickMenuItem(page, 'undoRepost'))) { await page.keyboard.press('Escape'); break }
          await sleep(500); undone = true; break
        } catch { await page.keyboard.press('Escape'); await sleep(1000) }
      }
      if (!undone) { await page.evaluate(() => window.scrollBy(0, 300)); await sleep(800); continue }
    } else {
      let opened = false
      for (let retry = 0; retry < 3; retry++) {
        try {
          const fresh = await findOwnPost(page, handle); if (!fresh) break
          const more = await fresh.article.$('button[aria-label="More"]'); if (!more) break
          await more.click()
          try { await page.waitForSelector('[role="menuitem"]', { timeout: 3000 }) } catch { break }
          opened = true; break
        } catch { await page.keyboard.press('Escape'); await sleep(1000) }
      }
      if (!opened) { await page.evaluate(() => window.scrollBy(0, 300)); await sleep(800); continue }
      const hasDel = await page.evaluate(() => Array.from(document.querySelectorAll('[role="menuitem"]')).some(i => (i as HTMLElement).innerText?.trim().toLowerCase() === 'delete'))
      if (!hasDel) {
        await page.keyboard.press('Escape'); await sleep(300)
        await page.evaluate(() => window.scrollBy(0, 300)); await sleep(800)
        emptyScrolls++; if (emptyScrolls > 10) { log('Too many non-deletable — stopping.'); break }
        continue
      }
      emptyScrolls = 0
      await clickMenuItem(page, 'delete')
      await confirmDelete(page)
    }

    const outcome = await waitForDeleteOutcome(page, meta)
    if (outcome.status === 'limited') {
      log(`⏳ X throttled the delete: "${outcome.notice}"`)
      noteLimited(guard); failStreak = 0
      await page.keyboard.press('Escape').catch(() => {})
      continue
    }
    if (outcome.status !== 'gone') {
      failStreak++
      log('⚠️  Post did not disappear — backing off…')
      await page.keyboard.press('Escape').catch(() => {})
      if (failStreak >= 2) { noteLimited(guard); failStreak = 0 }
      else await sleep(2000 + Math.floor(Math.random() * 2000))
      continue
    }
    failStreak = 0
    noteSuccess(guard)

    if (meta.tweetId && meta.tweetId === lastId) {
      sameIdStreak++
      if (sameIdStreak >= 3) { log('⚠️  Same ID — reloading…'); await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }); await sleep(3000); sameIdStreak = 0; lastId = null; continue }
    } else sameIdStreak = 0
    lastId = meta.tweetId

    count++
    entries.push({ index: count, text: meta.text, ...(meta.tweetId ? { tweetId: meta.tweetId } : {}), ...(meta.repliedToUrl ? { repliedTo: meta.repliedToUrl } : {}), ...(meta.postedAt ? { postedAt: meta.postedAt } : {}), deletedAt: new Date().toISOString() })
    log(`🗑️  [${count}] "${meta.text.substring(0, 80)}"`)
    saveLog(logFile, entries)
    await maybeRefresh(page, count, log)
    await pace()
  }
  log(`✅ ${tab}: done.`)
  return count
}

// ── Unlike posts ──────────────────────────────────────────────────────────────

interface LikedPost { article: ElementHandle<Element>; likeBtn: ElementHandle<Element> }

async function findLikedPost(page: Page): Promise<LikedPost | null> {
  const bars = await page.$$(ENGAGEMENT_LIKE)
  for (const bar of bars) {
    const btn = await bar.$('button[aria-pressed="true"]')
    if (!btn) continue
    const artHandle = await bar.evaluateHandle(el => (el as Element).closest('article'))
    const art = artHandle.asElement()
    if (art) return { article: art, likeBtn: btn }
    await artHandle.dispose()
  }
  return null
}

async function unlikePosts(
  page: Page, profileUrl: string, logFile: string,
  guard: GuardState, deleteLimit: number, appendMode: boolean, log: LogFn,
): Promise<number> {
  const entries = loadLog<UnlikedEntry>(logFile, appendMode)
  let count = entries.length, emptyScrolls = 0, failStreak = 0
  log('\nNavigating to likes tab…')
  await page.goto(`${profileUrl}/likes`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  try { await page.waitForSelector(ENGAGEMENT_LIKE, { timeout: 12000 }) }
  catch { log('No likes — skipping.'); return 0 }
  log('Starting unlike…\n')
  while (count < deleteLimit) {
    if (guard.limited) { await waitForCooldown(page, guard, log); continue }
    const target = await findLikedPost(page)
    if (!target) {
      await page.evaluate(() => window.scrollBy(0, 500)); emptyScrolls++
      if (emptyScrolls > 9) { log('No more likes.'); break }
      await sleep(3000); continue
    }
    emptyScrolls = 0
    const text = await target.article.evaluate(n => {
      const own = (Array.from((n as HTMLElement).querySelectorAll('.whitespace-pre-wrap')) as HTMLElement[])
        .find(t => t.closest('article') === n)
      return (own?.innerText ?? '(no text)').trim()
    }) as string
    await target.likeBtn.click()
    let unliked = false
    for (let i = 0; i < 5; i++) {
      await sleep(800)
      const still = await target.article.$('[data-engagement-action="like"] button[aria-pressed="true"]')
      if (!still) { unliked = true; break }
    }
    if (!unliked) {
      const notice = await readRateLimitNotice(page)
      if (notice) { log(`⏳ X throttled the unlike: "${notice}"`); noteLimited(guard); failStreak = 0 }
      else {
        failStreak++
        log('⚠️  Unlike failed — backing off…')
        if (failStreak >= 2) { noteLimited(guard); failStreak = 0 }
        else await sleep(2000 + Math.floor(Math.random() * 2000))
      }
      continue
    }
    failStreak = 0
    noteSuccess(guard)
    count++
    entries.push({ index: count, text, unlikedAt: new Date().toISOString() })
    log(`💔 [${count}] "${text.substring(0, 80)}"`)
    saveLog(logFile, entries)
    await maybeRefresh(page, count, log)
    await pace()
  }
  log('✅ likes: done.')
  return count
}

// ── Unfollow accounts ────────────────────────────────────────────────────────

interface FollowingRow { handle: string; displayName: string; profileUrl: string|null; btn: ElementHandle<Element> }

async function findFollowingRow(page: Page): Promise<FollowingRow | null> {
  const btn = await page.$('button[aria-label^="Unfollow @"]')
  if (!btn) return null
  const info = await btn.evaluate(el => {
    const label = el.getAttribute('aria-label') ?? ''
    const m = label.match(/^Unfollow @([A-Za-z0-9_]+)/)
    const row = (el as Element).closest('[data-href]') as HTMLElement | null
    const href = row?.getAttribute('data-href') ?? ''
    const dn = row?.querySelector('div[dir="auto"]') as HTMLElement | null
    return { handle: m ? m[1] : '', profileUrl: href ? `https://x.com${href}` : null, displayName: dn?.innerText?.trim() ?? '' }
  }) as { handle: string; profileUrl: string|null; displayName: string }
  if (!info.handle) return null
  return { ...info, btn }
}

async function unfollowAccounts(
  page: Page, profileUrl: string, logFile: string,
  guard: GuardState, deleteLimit: number, appendMode: boolean, log: LogFn,
): Promise<number> {
  const entries = loadLog<UnfollowedEntry>(logFile, appendMode)
  let count = entries.length
  let emptyScrolls = 0, failStreak = 0

  log('\nNavigating to following tab…')
  await page.goto(`${profileUrl}/following`, { waitUntil: 'domcontentloaded', timeout: 30000 })
  try { await page.waitForSelector('button[aria-label^="Unfollow @"]', { timeout: 12000 }) }
  catch { log('No following list — skipping.'); return 0 }

  log('Starting unfollow…\n')

  while (count < deleteLimit) {
    if (guard.limited) { await waitForCooldown(page, guard, log); continue }

    const row = await findFollowingRow(page)
    if (!row) {
      await page.evaluate(() => window.scrollBy(0, 500))
      emptyScrolls++
      if (emptyScrolls > 9) { log('No more followed accounts.'); break }
      await sleep(3000)
      continue
    }

    emptyScrolls = 0
    await row.btn.click()

    let unfollowed = false
    try {
      await page.waitForSelector('[role="dialog"]', { timeout: 2500 })
      const confirmed = await page.evaluate(() => {
        const dlg = document.querySelector('[role="dialog"]')
        if (!dlg) return false
        const btn = (Array.from(dlg.querySelectorAll('button')) as HTMLElement[])
          .find(b => /^unfollow$/i.test((b.innerText ?? '').trim()))
        btn?.click()
        return !!btn
      })
      if (confirmed) {
        await sleep(1200)
        unfollowed = await page.evaluate((h) => !document.querySelector(`button[aria-label="Unfollow @${h}"]`), row.handle)
      } else {
        await page.keyboard.press('Escape')
      }
    } catch {
      await page.keyboard.press('Escape')
      await sleep(800)
    }

    if (!unfollowed) {
      const notice = await readRateLimitNotice(page)
      if (notice) { log(`⏳ X throttled the unfollow: "${notice}"`); noteLimited(guard); failStreak = 0 }
      else {
        failStreak++
        log(`⚠️  Unfollow failed for @${row.handle} — backing off…`)
        if (failStreak >= 2) { noteLimited(guard); failStreak = 0 }
        else await sleep(2000 + Math.floor(Math.random() * 2000))
      }
      continue
    }
    failStreak = 0
    noteSuccess(guard)

    count++
    entries.push({
      index: count,
      handle: row.handle,
      displayName: row.displayName || undefined,
      profileUrl: row.profileUrl || undefined,
      unfollowedAt: new Date().toISOString(),
    })
    log(`➖ [${count}] @${row.handle}`)
    saveLog(logFile, entries)
    await pace()
  }

  log('✅ following: done.')
  return count
}

// ── Public entry ──────────────────────────────────────────────────────────────

export async function runXCleaner(opts: XCleanerOptions, log: LogFn): Promise<RunSummary> {
  const { username, deleteLimit, appendMode, operations, filters, outputDir, chromePath } = opts
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true })

  const startTime = Date.now()
  const browser   = await launchBrowser(chromePath)
  const guard     = newGuard()
  const page      = await setupPage(browser, guard)

  let totalDeleted = 0
  let totalUnliked = 0
  let totalUnfollowed = 0

  try {
    log('\nOpening X…')
    await page.goto('https://x.com', { waitUntil: 'domcontentloaded', timeout: 60000 })
    await sleep(2000)

    if (!(await checkLoggedIn(page))) {
      log('Not logged in — showing overlay in browser.')
      await waitForLogin(page, log)
    }
    log('Logged in ✓')

    let profileUrl: string
    if (username?.trim()) {
      profileUrl = `https://x.com/${username.trim().replace('@', '')}`
      log(`Using provided username: @${username.trim().replace('@', '')}`)
    } else {
      log('Auto-detecting username…')
      const detected = await detectUsername(page, log)
      if (!detected) throw new Error('Could not auto-detect username.\nPlease enter it manually in the Username field.')
      log(`Detected: @${detected}`)
      profileUrl = `https://x.com/${detected}`
    }

    const handle = profileUrl.split('/').pop()!.toLowerCase()
    const out    = (name: string) => join(outputDir, name)

    if (operations.includes('posts'))      totalDeleted += await deletePosts(page, profileUrl, 'posts',      out('deleted-posts.json'),      guard, handle, deleteLimit, appendMode, filters, log)
    if (operations.includes('reposts'))    totalDeleted += await deletePosts(page, profileUrl, 'reposts',    out('deleted-reposts.json'),    guard, handle, deleteLimit, appendMode, filters, log)
    if (operations.includes('replies'))    totalDeleted += await deletePosts(page, profileUrl, 'replies',    out('deleted-replies.json'),    guard, handle, deleteLimit, appendMode, filters, log)
    if (operations.includes('unlike'))     totalUnliked += await unlikePosts(page, profileUrl,               out('unliked-posts.json'),      guard, deleteLimit, appendMode, log)
    if (operations.includes('unfollow'))   totalUnfollowed += await unfollowAccounts(page, profileUrl,       out('unfollowed-accounts.json'), guard, deleteLimit, appendMode, log)
    if (operations.includes('media'))      totalDeleted += await deletePosts(page, profileUrl, 'media',      out('deleted-media.json'),      guard, handle, deleteLimit, appendMode, filters, log)
    if (operations.includes('highlights')) totalDeleted += await deletePosts(page, profileUrl, 'highlights', out('deleted-highlights.json'), guard, handle, deleteLimit, appendMode, filters, log)

    log('\n✅ All operations complete.')
    return { success: true, totalDeleted, totalUnliked, totalUnfollowed, operations, outputDir, durationMs: Date.now() - startTime }
  } catch (err: any) {
    return { success: false, totalDeleted, totalUnliked, totalUnfollowed, operations, outputDir, error: err.message, durationMs: Date.now() - startTime }
  } finally {
    await browser.close()
  }
}
