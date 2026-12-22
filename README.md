# Reform

Reform tests a web app the way a person would, finds out why something doesn't
work, and proposes a fix. You approve the fix, Reform applies it and runs the
same test again. A fix that doesn't pass is undone.

You say what should work in plain words:

> Add a tea to the cart and see 1 item in it

Reform then:

1. plans the browser steps
2. runs them in a clean browser and records errors, failed requests and pictures
3. finds the cause in your source files and writes the smallest edit that fixes it
4. shows you the cause and the edit, and waits for your yes
5. applies the edit, runs the same test again and checks that other pages still work
6. keeps the fix if everything passes, or undoes it and tries again

## Try it

You need Node 22.18 or newer.

```bash
npm install
npx playwright install chromium
npm run demo -- --offline
```

This opens Reform on a small tea shop with two planted bugs. `--offline` uses
scripted replies, so it needs no key and calls no model. It only knows the
shop's two saved tests. With a key set, leave `--offline` out and type any goal.

## Explore the whole app

Press **Explore the whole app** on Reform's page, or run `reform --explore`.
No goal is needed. Reform:

1. opens your app and lists everything a person could press: buttons, links,
   menus, tabs, dropdowns, forms, and plain elements that act as buttons
2. presses each one in a clean browser and records where it leads, what it
   shows, the requests it makes and the functions in your code that it runs
3. does the same on every screen that this leads to, menus and dialogs included
4. draws a map with the paths, the problems, the functions that no press ran,
   and what the map leaves out

Choose a problem on the map and press **Find the cause** to send it through the
repair loop. The whole map is also saved in `agent/runtime/explore-map.json`.

Requests that could change data are held back at first, so what comes after a
save or a delete isn't mapped. Tick "Let presses change data", or pass
`--change-data`, to send them for real. Use a test copy of your app for that.
A `GET` request always goes out, so an app that deletes on a `GET` isn't safe
to explore. To explore behind a sign-in, start after a saved test that signs in.
That test's own requests are sent.

Real apps loop, so the number of literal paths has no end. Reform counts paths
that don't visit a screen twice, and treats two screens as one when they are the
same page with the same controls. It stops at 400 presses, 80 screens or 15
minutes. It doesn't hover, drag, upload files, use the keyboard, look inside
iframes, or follow links out of the app. Counting functions needs Chromium.

## Use it on your project

Link the command once, from this repo:

```bash
npm link
```

Set a key:

```bash
export ANTHROPIC_API_KEY=...
```

Then, in your project's folder:

```bash
reform
```

Reform starts your app's `dev` script and opens its own page. If your app is
already running, give its address instead:

```bash
reform --url http://localhost:3000
```

Commit your work before you let any tool edit it. `reform --help` lists every
option.

### Saved tests

A `tests/*.json` file in your project is offered on the page as a saved test.
See [tests/README.md](tests/README.md) for the format.

### In-page overlay and edit mode

`reform --overlay` also starts a proxy that adds Reform's panel to your app's
own pages, with Edit Mode for changing an element that you point at.

## Models

With Claude, each job goes to its own model:

| Job | Model | Change it with |
| --- | --- | --- |
| Plan the browser steps | `claude-haiku-5-5` | `REFORM_PLAN_MODEL` |
| Find the cause and write the first fix | `claude-sonnet-5-6` | `REFORM_DIAGNOSE_MODEL` |
| Take over when a fix fails | `claude-opus-5-6` | `REFORM_ESCALATE_MODEL` |
| Edit Mode | `claude-sonnet-5-6` | `REFORM_EDIT_MODEL` |

Reform sends the model the goal, the page's text, the errors it saw, and up to
12 source files that look relevant. It never sends `.env` files.

Other providers work too. Reform uses the one whose key is set (`ZAI_API_KEY`,
`OPENROUTER_API_KEY` or `OPENAI_API_KEY`), or the one that
`REFORM_LLM_PROVIDER` names. `REFORM_LLM_MODEL` sets one model for every job,
and OpenAI needs it. You can keep these settings in a `.env` file in this repo.

## What Reform won't do

- write a file before you say yes, unless you pass `--no-approval`
- edit files outside your project, `.env` files, `node_modules` or `.git`
- keep a fix that fails the test or breaks a page that worked before
- overwrite an edit you made while a fix was waiting
- take requests from other websites: the agent only listens on your own machine

## Repo layout

- `agent/src/` runs the loop: `flowPlanner` plans, `browserFlow` tests, `explorer` maps the app, `llm` and `models` ask for a fix, `project` edits files, `repairLoop` ties them together and `server` serves the page
- `agent/ui/` is Reform's page
- `agent/test/` holds the tests that run the whole loop
- `demo/tea-shop/` is the shop with the planted bugs
- `scripts/` has the `reform` command and the overlay's proxy
- `shared/` has the types that all parts use

## Work on Reform

```bash
npm test
npm run typecheck
```

The tests run the real server against the tea shop. They use Chromium when it's
installed, and otherwise a stand-in that runs the page's scripts without drawing
it. Set `REFORM_TEST_BROWSER=chromium` to insist on Chromium, as the GitHub check
does. `npm run --workspace @reform/agent shots` saves pictures of Reform's page.
