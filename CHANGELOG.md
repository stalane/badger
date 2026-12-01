# Changelog

## 0.1.3

### Fixed

- Bulk deletes no longer trip X's rate limit almost immediately. Actions are paced with a randomized 4–8s gap, and X's soft throttle ("Something went wrong. Try deleting your post again in a minute.") is now detected alongside HTTP 429s. Throttled runs back off exponentially (60s → 120s → 240s → 300s, with jitter) and reload before resuming instead of retrying the same post in a tight loop.
- The scraper follows X's 2026 DOM redesign (`data-href`, `data-engagement-action`, and `aria-label` anchors) instead of the removed `data-testid` hooks, restoring login detection, username detection, post/reply/media deletion, unlike, and unfollow.

## 0.1.2

### Fixed

- Reposts were never undone: X now serves them only at `/<user>/reposts`, not the default profile timeline. Reposts are a separate operation with a `deleted-reposts.json` log.

## 0.1.1

### Added

- Unsigned macOS DMG (ad-hoc signature) built in CI — right-click → Open to run.
- SHA256SUMS.txt published with every release.
- Sidebar and titlebar brand marks (badger logo + tagline).

### Changed

- Bumped the app version to `0.1.1`.
- Dropped the AppX target (needs a paid Store certificate; NSIS covers Windows).

## 0.1.0

### Added

- Initial Badger release: X/Twitter cleanup (posts, replies, media, highlights, unlike, unfollow) with date, keyword, reply-target, engagement-ceiling, and skip-pinned filters.
- Browser-native login overlay, username auto-detection, JSON run logs, and results browser.
