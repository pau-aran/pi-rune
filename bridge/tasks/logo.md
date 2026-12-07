# logo: a native Daisy Bloom logo and app icon

Repo root. Read `tasks/_wave5-common.md` and `tasks/logo.md`'s history (`apps/desktop/src/shell/view/pi_mark.rs`, wave 1).

## Goal
The user wants the logo "more native". Today:
- The new-session mark is five flat rectangles approximating pi.dev's logo (`https://pi.dev/logo-auto.svg`), colours washed 40% toward white, same in light and dark.
- The window/taskbar/dock icon, Linux `.desktop` icon, Windows `.ico` and macOS `.icns` (`apps/desktop/assets/icon*`, `assets/icon/build.py`) are still OpenCode's.
- Other places may still draw OpenCode's mark (loading/boot screen, about, empty states, tray, notifications, favicon for `apps/web`).

## Work
1. **Investigate** how upstream draws its own wordmark and icons natively (vector paths via Rune/`rune-parts`, theme tokens, the Easter-egg wordmark in `features/egg`), and every place an OpenCode logo or icon is drawn or bundled. Fetch the real pi.dev logo SVG(s).
2. **Make the mark native**: draw the real pi logo geometry as vector, using the app's theme (light/dark, accent tokens) the way upstream draws its wordmark, crisp at any zoom. Keep it in fork-owned files.
3. **App icon**: generate Daisy Bloom icons for every platform from the pi logo with the existing `assets/icon/build.py` pipeline (or document why not), and replace the files. Check the Windows exe icon resource (`crates/win-install`, `apps/desktop/build.rs`) and Linux packaging pick them up.
4. Replace any other OpenCode logo found in step 1 with the same mark, fewest upstream lines possible.

If the logo direction is a matter of taste (colours, washed vs. full, wordmark "Daisy Bloom" text beside it or not), produce 2–3 variants as snapshots in `/tmp/daisy-bloom-logo/variants/`, implement the one you judge best, and list the others in your report so the user can choose.

## Ports
Direct mode bridge on `4321`, `RUNE_DIRS_ROOT=/tmp/daisy-bloom-logo`.

## Done when
- Snapshots you looked at, light and dark, of the new-session page and any other replaced place; the generated icon PNGs looked at.
- `scripts/guardrails.sh` passes. Report files changed (binary assets listed separately) and upstream line count.
