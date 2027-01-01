This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy (Cloudflare Workers)

The site runs on Cloudflare Workers (free plan) via [OpenNext](https://opennext.js.org/cloudflare), served at `watch.hassandev.me`. Videos are served from the R2 custom domain `media.hassandev.me`.

```bash
bun run preview   # build + run locally in the Workers runtime
bun run deploy    # build + deploy (needs CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID in the environment)
```

Non-secret vars live in `wrangler.jsonc`. Secrets are set once with `bunx wrangler secret put <NAME>`:
`GOOGLE_SHEET_ID`, `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY`.

## Author

Built by [Hassan Aziz](https://hassandev.me).

## Backups

Published videos stay in R2 for 90 days (a lifecycle rule on the bucket). `watchhassandev archive` uploads each one to
YouTube as a private video, then deletes the local folder once YouTube has finished processing it, including
`raw.mp4`. Maestro runs it daily. `--dry-run` shows what it would do.
