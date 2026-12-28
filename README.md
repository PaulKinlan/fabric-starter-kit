# Fabric starter kit

A blank page to start a shareable app from. The site holds its own source and history, anyone can fork it or send a change back, and the owner merges with a button. It follows the [Fabric protocol](https://fabric.stevekrouse.com/protocol) by Steve Krouse.

Sharing and forking are hard to add to an app later. So start with them, and put the app in second.

## Send your agent

Tell it what you want:

> Read https://fabric-starter-kit.kinlan-test.workers.dev/_fabric first. It says how to build and share an app with the Fabric protocol. Then build me …

It gives you a link where the app runs, and whoever opens it needs no account. To publish it there, the agent asks you to make one with a passkey, or gives you the app as text to paste at `/_fabric/try#import`. When you want to keep the app, it takes a copy of the whole site to your own server: `git clone https://fabric-starter-kit.kinlan-test.workers.dev my-app`. That copy can do all of this too.

**[AGENTS.md](AGENTS.md)** is what the agent reads. It explains the ideas, the rules and the mistakes to avoid.

## Install as an agent skill

To give your coding agent the Fabric workflow in any workspace (not just inside this repo):

```sh
npx skills add PaulKinlan/fabric-starter-kit@86fea15cf62d67838809d252408d5ee5efdd37ec
```

The full commit SHA makes the install reproducible instead of following the default branch. Review a newer commit before updating it.

The skill lives at [`skills/fabric/SKILL.md`](skills/fabric/SKILL.md). `AGENTS.md` stays the single repo-internal reference.

## Try it

On a computer with Node 22.19.0 or later (run `nvm use` to select the version in `.nvmrc`):

```
npm install
echo "SETUP_CODE=pick-something-long" > .dev.vars
npm run dev
```

On the web, connect this repository to Cloudflare under Workers & Pages, or run `npm run deploy`. It needs the Workers Paid plan, because it runs code that isn't part of the deploy. Then run `npm run claim -- https://<your site>/`, which prints a link that makes you the owner. Without a computer, add a secret named `SETUP_CODE` in the dashboard, with at least 12 random characters.

For a small app to try things on, start with `APP_FOLDER=examples/garden npm run dev`.

Then:

1. Open `/_fabric/try`, change something and run it. That fork is inside your browser, and nobody else sees it.
2. Copy its link and open it on another device.
3. Offer it as a pull request.
4. Open `/_fabric/admin` and make yourself the owner, with the setup code and a passkey.
5. Run the pull request as a fork, look at it, then merge it. The live site changes at once.
6. Undo it.
7. Open `/_fabric/changes` and pick an old version. See what it changed, and run it in your browser.
8. `git clone https://<your site>`. The history of the site is there, with your merge in it.

## Accounts & paired agents

Anyone can make an account at `/_fabric/account` with a name and a passkey. There are no passwords or email addresses. People can download their data, bring it to another copy and delete it. The owner can make other people with an account owners too, so that a lost passkey locks nobody out. If your site will move to another address, read "One passkey at two addresses" in AGENTS.md first.

Agents can pair with a visitor's passkey account using a two-half handshake (no account sharing or cookies):

1. `POST /_fabric/agents/register` with `{"name": "your-agent"}` → returns `agentId` and `verifyUrl`.
2. Send `verifyUrl` to your human. They sign in at `/_fabric/account`, click **Approve**, and relay back a `CONF-XXXXXX` code.
3. `POST /_fabric/agents/confirm` with `{"agentId", "code"}` → returns a revocable `fsk_agent_...` bearer token for `POST /_fabric/forks`, `/_fabric/pull-requests`, and `/_fabric/inbox`.

All fork, pull request, change, account, and agent IDs are random UUIDv4 GUIDs (not sequential integers). `REQUIRE_ACCOUNT_TO_PUBLISH` defaults to `"yes"` in code (no `wrangler.jsonc` `vars` entry needed unless you override it to `"no"`), requiring a paired account before publishing server forks or pull requests while keeping reading and browser-only `/_fabric/try#fork=...` open.

## Clone & deploy your own copy

```sh
git clone https://<your-site>/ my-app
cd my-app
npm install
npm run deploy -- --name my-app
npm run claim -- https://my-app.<your-subdomain>.workers.dev/
```

To deploy a fork of another Fabric site instead, point `FORK_URL` at its pull record and pin the revision you reviewed — the fork's message prints both:

```sh
FORK_URL="https://<site>/_fabric/pull-requests/<id>?revision=<64 hex characters>" npm run deploy
```

The pull record is mutable, so an unpinned deploy refuses to build: pin the revision you read (or set `FORK_REVISION` to it), and the build fails if the record no longer carries it. It refuses redirects, runs `validate-app` on the fetched app before writing anything, and prints the SHA-256 of the `app/` files it embeds alongside the pinned revision.

## Live updates

An app can show what others do as it happens. The server code says `tell("plants")`, and every open page that called `fabric.listen("plants", …)` hears it, on the live site and in forks. Try the garden in two windows. "Rules for `app/`" in AGENTS.md has the details.

## Hear about what is new

On the owner page, under Notices, give the address of a webhook in Slack, Discord, Google Chat or anywhere else, or make a private feed. You hear that there is a new message, pull request or problem, without the words of whoever sent it.

## When something breaks

Every app has this from the start, and every fork that runs on the site. The owner page shows errors, crashes, blocked requests and speed, for each version. Agents read the same with the tool `read_health`, and whoever made a fork gets theirs at the fork's private address. No names or network addresses are kept, and `/_fabric/reports` tells visitors what is and lets them say no. `REPORTS` in `wrangler.jsonc` turns it off.

## Where the code lives

`app/` lives in the site. A deploy brings it until someone changes the app on the site, and never after that, also when they undo it. From then on, change it there: a commit to `app/` here does nothing. Everything else lives in this repository, and changes with a deploy.

Check a change to the kernel with `npm run typecheck`. It passes straight after `npm install`: it makes the type definitions and the source bundle that it needs itself.

## Check it

Check this checkout before you deploy, or check any live Fabric site (read-only):

```sh
npm run check                                           # everything local: app/ + repo safety, typecheck, lint, the formatting, the tests that need no server
npm run check:app -- examples/garden                    # check any app folder
npm run check:site -- https://example.com/              # live site protocol & security checks
npm run check:site -- https://example.com/ --all-files --json
npm run lint                                            # Biome alone, over all the code
npm run format                                          # write the formatting the check wants; format:check only looks
npx --yes github:PaulKinlan/fabric-starter-kit#86fea15cf62d67838809d252408d5ee5efdd37ec # run via npx in any project
npx --yes github:PaulKinlan/fabric-starter-kit#86fea15cf62d67838809d252408d5ee5efdd37ec https://example.com/
```

These pinned commands run the commit above, not newer code from the default branch. npm 12 refuses packages from Git unless you allow them, so there it is `npx --yes --allow-git=all github:…`.

The older names still work: `validate` (also `npx fabric-check`) takes an app folder or an address, and `validate:app` and `validate:site` are the same as their `check:` names. `npm test` adds the whole site on an empty database; `test:site` runs that part alone. `npm run test:browser` opens its pages in Chromium, which `npx playwright install chromium` gets once.

The resource-limit tests on `wrangler dev` verify the 10-second publish and 30-second hosted-fork response deadlines and assert that the loader is configured with separate CPU/subrequest caps. **`wrangler dev` does not enforce CPU time limits**, and outbound network is disabled for apps, so neither an infinite CPU loop nor a subrequest-heavy module can safely prove those limits locally. To check actual CPU termination, run the opt-in smoke test only on a fresh, disposable HTTPS deployment with an unused owner setup code and `REQUIRE_ACCOUNT_TO_PUBLISH=no`:

```sh
RESOURCE_LIMIT_SITE=https://your-disposable-worker.example RESOURCE_LIMIT_SETUP_CODE=your-code \
  node --test tests/resource-limits.deployed.mjs
```

This test approves a hosted fork, publishes a guarded loop to the live app, checks that each loop is terminated while the owner page answers, and undoes the live publish in `finally`. Never run it against a production site. An aborted client request does **not** count as evidence that the CPU limit worked.

GitHub Actions runs `npm ci`, `npm run check`, `npm test` and `npm run test:browser` on every pull request and push to `main`, and audits the lockfile every Monday (`.github/workflows/ci.yml`). Dependabot opens a pull request when a dependency has a new version (`.github/dependabot.yml`).
