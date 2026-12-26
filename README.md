# Fabric starter kit

A blank page to start a shareable app from. The site holds its own source and history, anyone can fork it or send a change back, and the owner merges with a button. It follows the [Fabric protocol](https://fabric.stevekrouse.com/protocol) by Steve Krouse.

Sharing and forking are hard to add to an app later. So start with them, and put the app in second.

## Send your agent

Tell it what you want:

> Go to https://fabric-starter-kit.kinlan-test.workers.dev and follow what it says there. Build me …

It gives you a link where the app runs, without an account. When you want to keep the app, it takes a copy of the whole site to your own server: `git clone https://fabric-starter-kit.kinlan-test.workers.dev my-app`. That copy can do all of this too.

**[AGENTS.md](AGENTS.md)** is what the agent reads. It explains the ideas, the rules and the mistakes to avoid.

## Try it

On a computer with Node:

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
7. `git clone https://<your site>`. The history of the site is there, with your merge in it.

## Accounts

Anyone can make an account at `/_fabric/account` with a name and a passkey. There are no passwords or email addresses. People can download their data, bring it to another copy and delete it. If your site will move to another address, read "One passkey at two addresses" in AGENTS.md first.

## Where the code lives

`app/` lives in the site. A deploy brings it until someone changes the app on the site. From then on, change it there: a commit to `app/` here does nothing. Everything else lives in this repository, and changes with a deploy.

## Check it

`npm test` runs the whole site on an empty database. `npm run check -- https://example.com/` checks any site against the protocol, and only reads.
