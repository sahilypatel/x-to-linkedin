# x-to-linkedin

Every time you post on X, the post shows up on your personal LinkedIn within about 15 minutes.

- Only standalone posts. Quotes, replies, reposts, polls and posts with videos are skipped.
- One image: attached as-is.
- Several images: turned into a PDF, which LinkedIn shows as a swipeable carousel.
- AI looks at the caption and the images and writes the carousel title. Lowercase captions get lowercase titles.
- GitHub Actions does the posting. You start that workflow every 15 minutes. GitHub's own timer drops runs and leaves nothing in the Actions tab.

## What it costs

| Piece | Cost |
| --- | --- |
| Reading your X posts ([FxTwitter](https://github.com/FxEmbed/FxEmbed), no key) | Free |
| Posting to LinkedIn (official "Share on LinkedIn" API) | Free |
| GitHub Actions, every 15 minutes | Free on a **public** repo. A private repo uses more than the 2,000 free minutes a month. The built-in schedule is not reliable, so you start each run yourself. |
| AI carousel titles (optional, OpenAI or xAI) | A fraction of a cent per post |

## Setup (about 15 minutes)

You need Node 20.12+ and the [GitHub CLI](https://cli.github.com/) (`gh auth login`).

**1. Copy this repo.** Click **Use this template** and create a **public** repo. Clone it, then:

```bash
npm install
cp .env.example .env
```

Put your X username in `.env` as `X_HANDLE`.

**2. Create a LinkedIn app** at [linkedin.com/developers/apps](https://www.linkedin.com/developers/apps).

- LinkedIn asks you to link the app to a Company Page. Any page you admin works; nothing gets posted there. Posts go to your personal profile.
- On the **Products** tab, add **Share on LinkedIn** and **Sign In with LinkedIn using OpenID Connect**. Both are approved instantly.
- On the **Auth** tab, add `http://localhost:8765/callback` as a redirect URL, and copy the Client ID and Client Secret into `.env`.

**3. Connect your LinkedIn account:**

```bash
npm run auth
```

Approve in the browser. Your token is saved to `.env`.

**4. (Optional) AI titles.** Add an `OPENAI_API_KEY` (or `XAI_API_KEY`) to `.env`. Without one, the carousel title is the first line of your post. The title instructions are in [`src/title-prompt.md`](src/title-prompt.md), so edit them to match your voice.

**5. Try it without posting:**

```bash
npm run dry-run -- --tweet <id of one of your X posts>
```

This prints what would be posted and saves any PDF to `out/` so you can check it.

**6. Put the secrets on GitHub and start the clock.**

```bash
gh variable set X_HANDLE --body "your_x_username"
for k in LINKEDIN_ACCESS_TOKEN LINKEDIN_PERSON_URN LINKEDIN_TOKEN_EXPIRES_AT OPENAI_API_KEY; do
  gh secret set $k --body "$(grep "^$k=" .env | cut -d= -f2-)"
done
gh workflow run crosspost.yml
```

The first run only records your latest X post. Everything you post after that gets cross-posted.

Saving the workflow is not enough. The `schedule:` cron in the file is only a backup. GitHub drops those runs when Actions is busy, and a dropped run never appears in the Actions tab. On 8 December 2026 this repo's cron created zero runs over about ten hours, while `gh workflow run` worked every time.

Run [`scripts/dispatch.sh`](scripts/dispatch.sh) every 15 minutes from a machine that stays awake and is logged in with `gh auth login`.

On a Mac, replace `REPO_DIR` in [`scripts/launchd.plist.example`](scripts/launchd.plist.example) with the path to your clone, then:

```bash
sed "s|REPO_DIR|$(pwd)|g" scripts/launchd.plist.example > ~/Library/LaunchAgents/com.x-to-linkedin.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.x-to-linkedin.plist
```

That fires at :00, :15, :30 and :45 while you are logged in. A sleeping Mac waits until it wakes.

Or use cron:

```bash
crontab -e
# */15 * * * * /bin/zsh /full/path/to/x-to-linkedin/scripts/dispatch.sh
```

## Every 60 days

LinkedIn tokens expire after 60 days. A week before, the workflow shows a warning. To renew, run `npm run auth` again and rerun the `gh secret set` loop.

## Posting an older X post

Add it to `scheduled` in `state.json` and push. The `title` is optional.

```json
{ "tweetId": "1234567890", "at": "2026-12-09T09:30:00+05:30", "title": "10 Viral Hooks You Can Steal" }
```

Run `git pull` before editing, since the workflow commits `state.json` as it goes.

## Good to know

- FxTwitter is free and unofficial. If it ever breaks, the official X API charges about $0.001 per post when you read your own posts. Only `fetchRecentPosts` and `fetchPost` in `src/crosspost.js` would need to change.
- At most one post goes out per run (`MAX_POSTS_PER_RUN`), so a burst of X posts arrives on LinkedIn spaced out.
- Hashtags and @mentions come through as plain text. Posts longer than 3,000 characters are cut off.
