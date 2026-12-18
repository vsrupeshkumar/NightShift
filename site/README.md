# The Night Shift showcase site

A static page for people who want to see Night Shift without running it: `index.html` explains the crew, and
`report.html` is a real morning report from an offline demo night (`npm run demo:plug`, simulated SonarQube and
Tirion; the report says so at the top). `control-room.png` is `docs/img/control-room.png`; the fonts are the control
room's own, under the OFL. Deployed on Vercel with this folder as the root directory and no build step.

To refresh the sample report: run `npm run demo:plug`, then copy the `morning-report.html` path it prints to
`site/report.html`.
