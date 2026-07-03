# roomingo

Private 2-person synchronized movie watch party.

## Run locally
```bash
npm install
npm start
```
Open http://localhost:3000

## Deploy to Render
1. Push this repo to GitHub
2. Go to render.com → New Web Service → Connect repo
3. Build: `npm install` | Start: `npm start` | Node env
4. (Optional) Add a Disk (10GB) mounted at `/opt/render/project/src/public/uploads`
5. Deploy — share the URL with your guest

## Deploy to Railway
```bash
npm install -g @railway/cli
railway login
railway init
railway up
```

## Notes
- Max 2 people per room
- Max 1GB upload
- Rooms auto-delete 30 min after both users leave
- Video sync via WebSocket (play/pause/seek)
