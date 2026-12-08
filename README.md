# x-to-linkedin

Your best X post of the day shows up on your personal LinkedIn, rebuilt to read like a LinkedIn post.

- One LinkedIn post every 20 hours at most. Each new X post waits 6 hours, then the one with the most likes, bookmarks and reposts goes out.
- AI rebuilds the text for LinkedIn: one claim up top, a second line that earns the "see more" click, lists, no hashtags. It never adds a claim and never runs past 3x the X post's length.
- Posts that only make sense on X (timeline jokes, in-jokes, bare links) are skipped.
- Only standalone posts. Quotes, replies, reposts, polls and posts with videos are skipped.
- One image: attached as-is.
- Several images: turned into a PDF, which LinkedIn shows as a swipeable carousel.
- AI looks at the caption and the images and writes the carousel title. Lowercase captions get lowercase titles.
- Runs on GitHub Actions. No server and no Mac needed.

## What it costs

| Piece | Cost |
| --- | --- |
| Reading your X posts ([FxTwitter](https://github.com/FxEmbed/FxEmbed), no key) | Free |
| Posting to LinkedIn (official "Share on LinkedIn" API) | Free |
| GitHub Actions, every hour | Free. About 720 minutes a month, under the 2,000 free minutes a private repo gets. |
| AI rewrite and carousel titles (optional, OpenAI or xAI) | A fraction of a cent per post. About 30 posts a month. |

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

**4. (Optional) AI rewrite and titles.** Add an `OPENAI_API_KEY` (or `XAI_API_KEY`) to `.env`. Without one, the X text is posted as-is and the carousel title is the first line of your post. The instructions are in [`src/linkedin-prompt.md`](src/linkedin-prompt.md) and [`src/title-prompt.md`](src/title-prompt.md), so edit them to match your voice.

**5. Try it without posting:**

```bash
npm run dry-run -- --tweet <id of one of your X posts>
```

This prints the X text next to the LinkedIn version and saves any PDF to `out/` so you can check it.

**6. Turn on the schedule:**

```bash
gh variable set X_HANDLE --body "your_x_username"
for k in LINKEDIN_ACCESS_TOKEN LINKEDIN_PERSON_URN LINKEDIN_TOKEN_EXPIRES_AT OPENAI_API_KEY; do
  gh secret set $k --body "$(grep "^$k=" .env | cut -d= -f2-)"
done
gh workflow run crosspost.yml
```

The first run only records your latest X post. Everything you post after that gets cross-posted.

## Why one post a day, rebuilt

- **Rewrite, never copy.** LinkedIn's policy targets "repetitive, recycled" content, and slop is less likely to be shown beyond your network ([LinkedIn News](https://news.linkedin.com/2026/how-linkedin-is-tackling-ai-slop)). A verbatim X post and a padded AI post both fit that.
- **One a day is a choice.** LinkedIn's VP Product says more than one post a day doesn't hurt total reach ([Gyanda Sachdeva](https://linkedin.com/pulse/top-linkedin-feed-questions-2025-gyanda-sachdeva-anl2e)), and recommends 2 to 5 a week. Third-party studies find each extra post earns less ([LigoSocial](https://ligosocial.com/research/how-often-to-post-on-linkedin)). The gap sends only your best X post and stays clear of high-volume automated posting. Lower `MIN_HOURS_BETWEEN_POSTS` to post more.
- **Hashtags do nothing** for distribution. **Engagement bait gets demoted** ([LinkedIn News](https://news.linkedin.com/2026/ImprovingTheFeed)). **Links aren't penalized**, but the post has to stand alone without one.

The rewrite rules are in [`src/linkedin-prompt.md`](src/linkedin-prompt.md). Edit them to match your voice. Without an AI key the X text is posted as-is.

Want the old behaviour, every X post within the hour? Set the repo variables `MIN_HOURS_BETWEEN_POSTS=0` and `SETTLE_HOURS=0`, and `REWRITE=0` to skip the rewrite.

## Every 60 days

LinkedIn tokens expire after 60 days. A week before, the workflow shows a warning. To renew, run `npm run auth` again and rerun the `gh secret set` loop.

## Posting an older X post

Add it to `scheduled` in `state.json` and push. The `title` is optional. Add `text` to post your own LinkedIn version instead of the AI rewrite.

```json
{ "tweetId": "1234567890", "at": "2026-12-09T09:30:00+05:30", "title": "10 Viral Hooks You Can Steal" }
```

Run `git pull` before editing, since the workflow commits `state.json` as it goes.

## Good to know

- FxTwitter is free and unofficial. If it ever breaks, the official X API charges about $0.001 per post when you read your own posts. Only `fetchRecentPosts` and `fetchPost` in `src/crosspost.js` would need to change.
- X posts that don't get picked within 48 hours (`QUEUE_MAX_HOURS`) are never sent.
- Hashtags and @mentions come through as plain text. Posts longer than 3,000 characters are cut off.
