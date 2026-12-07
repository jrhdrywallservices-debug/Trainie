# Neon Room

A shared multiplayer 3D room with a persistent whiteboard for family artwork and messages, and glowing balls to kick around.

## Run

```bash
npm install
npm start
```

Open http://localhost:3000, enter a name, and share the URL with friends (in a Codespace: forward port 3000 and set its visibility to **Public**).

## Controls

| Input | Action |
|---|---|
| WASD | Move |
| Mouse | Look (click to lock pointer) |
| Hold left-click on the whiteboard in paint mode | Draw (within reach of the board) |
| Brush icon / B | Open the paint tray (releases the mouse) |
| 1–8 | Brush color |
| E / click near ball | Kick the ball |
| Esc | Release mouse |

The tray includes 24 swatches, a custom color picker, round and square brushes, a translucent marker, size and opacity sliders, and an eraser. Erasing removes paint locally without changing the original surface. There is no clear-all button or command. Click the room again after closing the tray to resume mouse look.

### On phones / tablets

Touch controls appear automatically: virtual joystick (bottom-left) to move and turn, and **KICK** near the ball. Use the brush tray to switch between paint mode (draw on the whiteboard with your finger) and look mode (drag to look). Touch starts in look mode. Only the whiteboard is paintable.

## Saved Artwork

The server saves each paint or eraser stroke to `data/paint.jsonl` before sharing it with everyone, and replays that history for new arrivals and after restarts. Older marks are not discarded. Clients reconnect automatically if their connection drops; drawing is paused while disconnected. A server-confirmed stroke is durable; an unconfirmed stroke may need to be redrawn after a connection loss.

Back up `data/paint.jsonl` regularly. Set `PAINT_DATA_DIR` to a directory on a persistent disk or mounted volume when deploying. A Codespace or container's disposable filesystem is not permanent storage: deleting it without a backup or persistent volume deletes the artwork. Keep the same data directory between deployments. The journal grows with use.

```bash
PAINT_DATA_DIR=/path/to/persistent/art npm start
npm test
```

Only whiteboard strokes are displayed and new strokes on other surfaces are rejected. Earlier room-surface strokes remain in the journal but are not rendered; existing whiteboard artwork is preserved. The shared room has no access control; anyone with its URL can draw or erase small areas, so share it only with trusted people.
