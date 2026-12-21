# Our planner

A shared planner for two: each of your days, plans together, dinners and groceries, and notes to each other. Updates live on both phones.

Open it with your private link (the one with ?s=...). Anyone with that link can see and change your planner, so keep it between you two.

## Phone notifications

Two one-time steps, both done by you (they involve secret keys, so Claude can't type them in).

### 1. Give the reminder job its Firebase key

1. Firebase console → project **our-planner-9d336** → gear → Project settings → Service accounts → **Generate new private key**. A `.json` file downloads.
2. Signed in to GitHub as **ASavoy3**, open this repo → **Settings** → Secrets and variables → Actions → **New repository secret**.
3. Name: `FIREBASE_SA`. Secret: paste the whole contents of the `.json` file. Save.
4. Delete the downloaded `.json` file.

### 2. Make reminders arrive on time

GitHub's built-in timer only runs the job every few hours, so a free outside timer starts it every 10 minutes.

1. On GitHub: your picture → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token.
   - Name: `planner timer`. Expiration: 1 year.
   - Repository access: **Only select repositories** → `my-whole-life`.
   - Permissions → Repository permissions → **Actions: Read and write**. Nothing else.
   - Generate, and copy the token.
2. Make a free account at **cron-job.org** → Create cronjob:
   - URL: `https://api.github.com/repos/ASavoy3/my-whole-life/actions/workflows/notify.yml/dispatches`
   - Schedule: every 10 minutes.
   - Advanced → Request method **POST**.
   - Headers: `Accept: application/vnd.github+json`, `Authorization: Bearer <your token>`, `User-Agent: planner-timer`.
   - Request body: `{"ref":"main"}`
   - Save. Its history should show status **204** each run.
3. In GitHub → Actions → Phone notifications, runs now appear every 10 minutes.

## Keep it safe

Settings → **Save a backup** downloads everything as a file. **Make a new link** moves everything to a fresh link and turns the old one off (send the new link to your partner).
