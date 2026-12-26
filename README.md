# Fabric starter kit

A small site that holds its own source. Anyone can read it, fork it and send a change back, and the owner merges with a button. It follows the [Fabric protocol](https://fabric.stevekrouse.com/protocol) by Steve Krouse.

**[AGENTS.md](AGENTS.md)** is the main thing here. Give it to a coding agent and ask for a site. It explains the ideas, the rules and the mistakes to avoid. The rest is an example that works.

## Start from a site

The address of any site made with this kit is all an agent needs:

> Fork https://fabric-starter-kit.kinlan-test.workers.dev and build me a …

Or do it yourself: `git clone https://fabric-starter-kit.kinlan-test.workers.dev my-site`.

## Try it

On a computer with Node:

```
npm install
echo "SETUP_CODE=pick-something-long" > .dev.vars
npm run dev
```

On the web, connect this repository to Cloudflare under Workers & Pages, or run `npm run deploy`. It needs the Workers Paid plan, because it runs code that isn't part of the deploy. Then add a secret named `SETUP_CODE`, with at least 12 random characters.

Then:

1. Open `/_fabric/try`, change something and run it. That fork is inside your browser, and nobody else sees it.
2. Copy its link and open it on another device.
3. Offer it as a pull request.
4. Open `/_fabric/admin` and make yourself the owner, with the setup code and a passkey.
5. Run the pull request as a fork, look at it, then merge it. The live site changes at once.
6. Undo it.
7. `git clone https://<your site>`. The history of the site is there, with your merge in it.

## Where the code lives

`app/` lives in the site. After the first deploy, change it there: a commit to `app/` here does nothing to a site that already runs. Everything else lives in this repository, and changes with a deploy.

## Check it

`npm test` runs the whole site on an empty database. `npm run check -- https://example.com/` checks any site against the protocol, and only reads.
