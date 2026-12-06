# Zombie Survival

A 3D zombie survival game in Three.js. The whole game is one file, `zombie-survival.html`.
`index.html` only forwards to it (the Pi and GitHub Pages both open `index.html` first).
Plain HTML/JS: there is no build step and no server.

## Deploying

- The game is live at http://game.lan. `main` on the `pi` remote is what everyone plays.
  (If game.lan doesn't load, the Pi is also at http://192.168.2.223:8093.)
- After every change that works: build if needed (this game has no build step), commit with a clear
  message, `git push pi main`, then `git push origin main` if origin exists (it does: GitHub,
  which also serves https://coconutzombie.github.io/zombie-survival/).
  Check that the push output says "Live on http://game.lan".
- Test before pushing. If something is broken or half done, don't push it. Say so instead.
- Experiments go on a branch. Only `main` goes live.
- Never commit passwords, API keys or other secrets.
