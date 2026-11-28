# Keep going: run in the day, run until you stop

Nights are unattended runs on a schedule. If the computer at home stays on while you are out,
**Keep going** (Tonight, in the dashboard) runs live again and again, like nights, until you stop it.

## What it does

1. Starts a live run, as Start a live night does.
2. When the run ends, waits a **random pause** between the shortest and the longest you set
   (30 to 90 minutes by default). After a run that applied to nothing the pause doubles, up to 3
   times and at most 6 hours, so a loop with nothing new does not read the boards again and again.
3. Starts the next run, and so on, until you press **Stop looping** or stop the run (Stop the
   run turns the loop off too).

A run the window closed on is resumed, not replaced.

## What keeps a board from seeing a bot

Everything a night has holds in every run of the loop:

- the **caps per night** for each board (views, search pages, applications), counted from the
  window's opening, so a loop that reaches them leaves the used-up board for the next night while
  the others go on;
- the **random gap** between actions on a board (20 to 60 seconds by default);
- **site stops**: a warning, a checkpoint or a login wall stops that board until the next night;
- **rotation across boards**: the next application is on another board than the last one when
  one is waiting, so no board sees applications from your account in a row;
- the **pauses between runs**, above.

## In the day

The run window (22:00 to 07:00 by default) also holds for the loop: outside it, the loop waits.
To run in the day, turn the window off (Settings, or `run_window: { enabled: false }` in
`pipeline.yml`). A run started from the dashboard also reads the **newest collected set** first
(the same fetch `up` does, a Collect run when the newest set is 3 hours old or more), so a daytime
run does not discover from the set the stack started with.

## More than one computer

Each computer has its own state, so each has its own loop, its own caps and its own pacing.
Two computers that apply on **the same board account** add up: the board sees both. Give each
a lower cap for that board in `pipeline.yml`, or run the loop on one computer and use the
others for other boards (turn a board off in `search.yml`). Use different pause ranges so the
runs do not start together.

## Settings

The state is in `runs/services/loop.json` (on, the pause range, the next time, the runs started),
so restarting the review UI keeps it. `AUTOPILOT_LOOP=0` turns the loop's clock off for the
review UI, for tests.
