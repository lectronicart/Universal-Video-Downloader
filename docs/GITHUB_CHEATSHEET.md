# Git And GitHub Cheat Sheet

This is a reusable guide for future projects.

## Core Idea

- Git is the version history on your machine.
- A commit is a save point.
- GitHub is the online copy of that history.
- A branch is a side path for a feature, fix, or experiment.
- `main` is usually the stable branch.

## Start A New Project On GitHub

In a local project folder:

```bash
git init
git add .
git commit -m "Initial commit"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/YOUR-REPO.git
git push -u origin main
```

## Daily Workflow

Check status:

```bash
git status
```

Save work:

```bash
git add .
git commit -m "Describe what changed"
git push
```

See history:

```bash
git log --oneline --decorate -10
```

See your unstaged code changes:

```bash
git diff
```

See staged changes before committing:

```bash
git diff --cached
```

## Branch Workflow

Update `main`:

```bash
git checkout main
git pull
```

Create and switch to a branch:

```bash
git checkout -b my-feature-name
```

Push a new branch to GitHub:

```bash
git push -u origin my-feature-name
```

Merge into `main`:

```bash
git checkout main
git pull
git merge my-feature-name
git push
```

Delete a finished branch:

```bash
git branch -d my-feature-name
git push origin --delete my-feature-name
```

## Helpful Commands

Show all local branches:

```bash
git branch
```

Show local and remote branches:

```bash
git branch -a
```

Show remotes:

```bash
git remote -v
```

Fetch remote updates without merging:

```bash
git fetch
```

Rename the current branch:

```bash
git branch -m new-branch-name
```

## Undo And Recovery

Unstage a file:

```bash
git restore --staged path/to/file
```

Discard unstaged changes in a file:

```bash
git restore path/to/file
```

Amend the last commit message or contents:

```bash
git add .
git commit --amend
```

See a compact reflog of where HEAD has been:

```bash
git reflog --oneline
```

## Authentication Notes

GitHub no longer accepts your normal account password for Git pushes over HTTPS.

Use GitHub CLI:

```bash
gh auth login -h github.com
gh auth setup-git
```

Then normal `git push` commands will work through that login.

## Good Habits

- Make small, meaningful commits.
- Write clear commit messages.
- Keep `main` stable.
- Use one branch per task.
- Pull `main` before starting new work.
- Do not commit build outputs, secrets, or `node_modules`.

## Good Commit Message Examples

```bash
git commit -m "Add login form validation"
git commit -m "Fix broken download retry logic"
git commit -m "Refactor API error handling"
```

## Common Files To Ignore

Typical `.gitignore` entries:

```gitignore
node_modules/
dist/
build/
.env
.DS_Store
*.log
```
