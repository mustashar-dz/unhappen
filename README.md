# Unhappen

**Undo for coding agents.** Your agent deletes a folder with a shell command, then does an hour of good work. Unhappen takes out the deletion and keeps the hour.

![Unhappen in 23 seconds](media/unhappen.gif)

```
$ unhappen list
2  17:10  Edit src/header.css
          ~1 changed   src/header.css
4  17:10  rm -rf photos .env
          -4 deleted   .env, photos/boat.jpg, photos/hills.jpg and 1 more
6  17:10  Edit src/checkout.js
          ~1 changed   src/checkout.js

$ unhappen undo 4
undo step 4 (rm -rf photos .env): 4 files
  restored  .env
  restored  photos/boat.jpg
  restored  photos/hills.jpg
  restored  photos/morning.jpg
Changed your mind? unhappen redo
```

Steps 2 and 6 are still there. The numbers in between are looks at the folder that found no change.

## Install

In Claude Code:

```
/plugin install unhappen --marketplace mustashar-dz/unhappen
```

Start a new session and that is all. There is nothing to configure. When something goes wrong, say it in your own words: *"bring back the folder you deleted"*, *"undo what you did to the header but keep the rest"*.

You need Node 20 or newer. Git is only used to compare and merge text.

From your own terminal, in the project folder:

```
npx github:mustashar-dz/unhappen list
```

With another agent or a script, start it through Unhappen. It then looks for changes every three seconds:

```
npx github:mustashar-dz/unhappen run -- your-agent
```

## Claude Code already has /rewind. Why this?

`/rewind` is good, and you should use it. [Its documentation](https://code.claude.com/docs/en/checkpointing#limitations) is open about what it leaves out, and those are the cases that hurt:

| | `/rewind` | Unhappen |
| :- | :- | :- |
| Files changed only by shell commands | not tracked | covered |
| Edits by most subagents | usually not restored | covered |
| Your own edits between two steps | can be lost | recorded as yours and kept |
| Take out one step from the middle | no, it returns to a point | yes |
| Take the undo back | | `unhappen redo` |
| Rewind the conversation too | yes | no |

And git? It knows what you committed. It does not know the file you never committed, or the `.env` it was told to ignore.

## Commands

| | |
| :- | :- |
| `unhappen list` | the steps that changed files |
| `unhappen show 12` | what step 12 changed, line by line |
| `unhappen undo` | take out the agent's last step. Again for the one before |
| `unhappen undo 12` | take out step 12 only |
| `unhappen undo 12 src/header.css` | only that file |
| `unhappen undo 12..15` | several steps in a row |
| `unhappen undo --turn` | your whole last request |
| `unhappen back 12` | everything exactly as it was before step 12 |
| `unhappen redo` | take back the last undo |
| `unhappen history src/header.css` | every step that touched a file |
| `unhappen view --open` | the timeline as a page |
| `unhappen status` | what is covered here, and what is not |
| `unhappen relink <old folder>` | you moved the project: take its record along |

Add `--dry-run` to see what would be written.

![The timeline page](preview.png)

## How it keeps your files safe

- **Before and after every step** that can change files, it looks at the whole project folder and copies what is new. That is how it tells the agent's work from yours. In a test project with 10,000 files the first look took 2.5 seconds and each later one 0.14 (MacBook, 8 GB).
- **Every undo saves the present state first**, so an undo can be undone.
- **It does not overwrite or delete a file it could not save first.** Each file is checked again right before it is written. If somebody changed it a moment ago, it is left alone and named.
- **Later edits are merged.** If you or the agent changed the same lines afterwards, it changes nothing and shows you where.
- **All copies are read and checked before the first file is written.** A damaged copy stops the undo. The copy of what is about to be replaced is checked too.
- **It never stands in the way.** If a copy fails or a file is not covered, the agent goes on and you get a message.
- **Nothing leaves your computer.** Copies are in `~/.unhappen`, readable only by you, for 14 days, or about 2 GB for each project. Old copies are removed while you work and when a session starts.

The tests include random work on a project: every return is compared with a reference copy, byte for byte.

## What it does not do

- It covers files inside the project folder. Not files elsewhere on your computer, commits, a database on a server, deployments or anything sent over the network.
- Files over 25 MB are not copied, and neither are folders that a tool can rebuild, such as `node_modules`. `unhappen status` names what is left out. A file being written at the moment of the copy, such as a busy local database, may be caught half way.
- When two steps run at the same time, a change can appear under the other one. What a background command does after its step has ended is listed as not the agent's. If you edit a file during a step, that edit counts as part of the step. When it cannot be known, for example after a step you refused, the change is listed as "not certain" and only taken out when you name it.
- Empty folders and the permissions of folders are not kept.
- Steps from before you installed it cannot be taken back.
- It is not a backup. It lives on the same disk as your project.
- It is tested on macOS. The automatic tests also run on Linux. Windows is untested.

To keep files out, add a `.unhappenignore` file with names, folders or `*` patterns. Limits can be changed with `UNHAPPEN_MAX_FILE_MB`, `UNHAPPEN_KEEP_DAYS`, `UNHAPPEN_MAX_STORE_MB` and `UNHAPPEN_MAX_FILES`.

## Licence

MIT. Made by [Mustashar](https://mustashar.org).
