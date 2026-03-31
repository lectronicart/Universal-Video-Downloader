# Universal Video Downloader Git Cheat Sheet

Use this from the project root:

```bash
cd "/Volumes/The Black Box/ChatGPT Codex/Universal-Video-Downloader"
```

## Most Common Workflow

Check what changed:

```bash
git status
```

Save a checkpoint:

```bash
git add .
git commit -m "Describe what changed"
git push
```

Run the desktop app:

```bash
npm run electron
```

Run the browser/server mode:

```bash
npm start
```

## Safe Feature Workflow

Start from stable `main`:

```bash
git checkout main
git pull
```

Create a branch for one task:

```bash
git checkout -b my-feature-name
```

Work, test, then save:

```bash
git add .
git commit -m "Describe what changed"
git push -u origin my-feature-name
```

Merge back into `main` when ready:

```bash
git checkout main
git pull
git merge my-feature-name
git push
```

Delete the finished branch:

```bash
git branch -d my-feature-name
git push origin --delete my-feature-name
```

## Useful Checks

See recent commits:

```bash
git log --oneline --decorate -10
```

See unstaged changes:

```bash
git diff
```

See staged changes:

```bash
git diff --cached
```

See which branch you are on:

```bash
git branch
```

## Good Commit Message Examples

```bash
git commit -m "Add download history view"
git commit -m "Fix Electron startup error"
git commit -m "Improve format picker layout"
```

## Important Project Notes

- `dist/` is intentionally ignored and should not be committed.
- Packaged app files such as `.dmg` and `.app` belong in releases, not normal Git history.
- `main` should stay stable. Use branches for features, fixes, and experiments.
