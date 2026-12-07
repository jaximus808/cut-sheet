# Cut Sheet

Cut Sheet is a local tool for making a contact sheet from a video. You open an mp4 file on your machine, step through
it one exact frame at a time, pick the frames you want, put the picks in the order you want, and export one PNG
contact sheet with a timecode under each frame. Your picks are saved to disk, so they are still there after a
restart. It needs Node 20 or newer and `ffmpeg` / `ffprobe` on your `PATH`. It has no npm dependencies.

## Run it

```sh
npm start
```

Then open http://localhost:3000 in a browser.

| Environment variable | Meaning | Default |
|---|---|---|
| `PORT` | HTTP port the server listens on | `3000` |
| `CUT_SHEET_DATA` | Folder where project state (source and picks) is kept | `./data` |

Type the absolute path of an mp4 into the path box and press Enter to open it.

Keys (when the focus is not in a text input):

| Key | Action |
|---|---|
| `ArrowLeft` / `ArrowRight` | Step back / forward one frame |
| `m` | Pick the current frame (added at the end of the list) |
| `Backspace` | Remove the last pick |

Drag a pick in the list to move it to a new position.

## HTTP API

Frame indices are 0-based. Positions are indices into the pick list. Errors answer JSON `{"error": "..."}` with a
4xx or 5xx status.

| Call | Answer |
|---|---|
| `GET /api/health` | 200 when the server is ready |
| `POST /api/open` `{"path": "<absolute mp4 path>"}` | `{"width","height","fps","frameCount","duration"}` (duration in seconds) |
| `GET /api/frame/<index>.png` | That exact frame as a PNG at source size |
| `GET /api/project` | `{"source": "<path>" or null, "picks": [frameIndex, ...]}` in pick order |
| `POST /api/picks` `{"frame": n}` | Appends a pick; answers the project |
| `DELETE /api/picks/<position>` | Removes that pick; answers the project |
| `POST /api/picks/move` `{"from": i, "to": j}` | Moves one pick; answers the project |
| `GET /api/sheet/layout?columns=4` | `{"columns","cellWidth","cellHeight","width","height","cells":[...]}` |
| `POST /api/sheet/export` `{"columns": 4, "path": "<absolute png path>"}` | Writes the sheet PNG; answers `{"path"}` |

Each layout cell is `{"frame","x","y","width","height","timecode"}`, in pick order, row by row. `x`, `y`, `width`
and `height` give where that frame's picture sits in the exported PNG; the timecode is printed below it. Timecodes
are `HH:MM:SS:FF` at the source frame rate (frame 121 at 2 fps is `00:01:00:01`). Each picture keeps the source
aspect ratio.

## How it was built

A fleet of Claude Code workers built Cut Sheet from tickets on a Tandem board
([jaximus808/tandem](https://github.com/jaximus808/tandem)). Each ticket's commit was checked against the owner's
rules, and then had to pass an acceptance check before it landed. The checks lived outside this repo, so no ticket
could change how it was graded. There is one commit per ticket on `main`, each titled with its ticket.

The checks are in [acceptance/](acceptance/), copied in after the build. From the repo root:

```sh
node acceptance/check.mjs all
```

The browser checks (`keys`, `roundtrip`) need playwright-core and a Chromium build: set `CUT_SHEET_PLAYWRIGHT` to
playwright-core's `index.mjs` and `CUT_SHEET_CHROME` to the browser executable.

## License

MIT. See [LICENSE](LICENSE).
