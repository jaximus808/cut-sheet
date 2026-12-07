# Cut Sheet: the contract the acceptance checks hold the app to

Cut Sheet is a local tool: open an mp4, step to exact frames, pick frames, put the picks in order, and export one
PNG contact sheet with a timecode under each frame. Picks survive a restart. Scope: constant frame rate mp4.

These checks live outside the app's repo on purpose, so no ticket can change what it is graded by. Every ticket's
`Check:` line runs one of them from the ticket's worktree:

    node /Users/jaxon/coding-project/cut-sheet-checks/check.mjs <name>

Names: `open`, `seek`, `order`, `reopen`, `layout`, `png`, `keys`, `roundtrip`. `all` runs every one.
Each prints what it compared and exits 0 only when everything matched.

## Running

- `npm start` in the repo root starts the server. It must read `PORT` (the HTTP port) and `CUT_SHEET_DATA`
  (a folder it owns for project state). The checks start it with both set, on a fresh folder.
- `GET /api/health` answers 200 once the server is ready (the checks wait up to 30 s).
- If `package.json` has dependencies and `node_modules` is missing, the checks run `npm install` first.
- Frame extraction may use the `ffmpeg` / `ffprobe` already installed on the machine (`/opt/homebrew/bin`).

## HTTP API

Frame indices are 0-based. Positions are indices into the pick list.

| Call | Answer |
|---|---|
| `POST /api/open` `{"path": "<absolute mp4 path>"}` | `{"width","height","fps","frameCount","duration"}` (duration in seconds) |
| `GET /api/frame/<index>.png` | that exact frame as a PNG at source size |
| `GET /api/project` | `{"source": "<path>" or null, "picks": [frameIndex, ...]}` in pick order |
| `POST /api/picks` `{"frame": n}` | appends a pick; answers the project |
| `DELETE /api/picks/<position>` | removes that pick; answers the project |
| `POST /api/picks/move` `{"from": i, "to": j}` | moves one pick; answers the project |
| `GET /api/sheet/layout?columns=4` | `{"columns","cellWidth","cellHeight","width","height","cells":[...]}` |
| `POST /api/sheet/export` `{"columns": 4, "path": "<absolute png path>"}` | writes the sheet; answers `{"path"}` |

Each layout cell is `{"frame","x","y","width","height","timecode"}`, in pick order, row by row. `x,y,width,height`
is where that frame's picture sits in the exported PNG; the timecode is printed below it. Timecode format is
`HH:MM:SS:FF` at the source frame rate (frame 121 at 2 fps is `00:01:00:01`). The picture keeps the source aspect.

## Browser (the page at `/`)

| Element | Meaning |
|---|---|
| `[data-testid=open-path]` | an input: typing an absolute mp4 path and Enter opens it |
| `[data-testid=viewer]` | shows the current frame (an `img` or `canvas`) |
| `[data-testid=frame-index]` | its text is the current frame index |
| `[data-testid=pick]` | one per pick, in pick order, each with `data-frame` |
| `[data-testid=export]` | a button: exports a 4-column sheet to `<CUT_SHEET_DATA>/sheet.png` |
| `[data-testid=export-path]` | appears after export; its text is the written path |

Keys (focus anywhere outside an input): `ArrowRight` / `ArrowLeft` step one frame, `m` marks the current frame as a
new pick at the end, `Backspace` removes the last pick. Reloading the page shows the same source and picks.

## Fixtures

`fixtures/steps.mp4` (320x180, 24 fps, 96 frames) and `fixtures/long.mp4` (320x180, 2 fps, 140 frames, 70 s).
Each frame is one solid colour, different from its neighbours, with its index in a box in the top-left corner,
so a one-frame error changes the colour. `fixtures/expected.json` has every frame's colour.
