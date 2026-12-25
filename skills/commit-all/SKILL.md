---
name: commit-all
description: 'Commit every change in the working tree as is, without re-reading file contents, either to the current branch or through a new issue and pull request. Use only when the user explicitly asks for this skill by name. Never select it automatically.'
disable-model-invocation: true
---

# Commit all

The user calls this skill when the work is finished and they want everything in the working tree committed exactly as it stands. Calling it is their approval to stage and commit all of it, so do not ask for confirmation or question which files belong.

An ordinary request to commit something does not select this skill. Use the GitHub workflow alone for that.

## Follow the GitHub workflow

Read `LIXPI_REPOSITORY_PATH` from the repository's `env.lixpi`, then read and follow `${LIXPI_REPOSITORY_PATH}/skills/github-workflow/SKILL.md`. It defines the repository configuration, branch names, commit message format, attribution rules, and issue and pull request steps.

This skill replaces only its staging rules. Stage everything with `git add .` instead of selecting relevant files, and skip the staged path check.

## Do not read the changes

The user has already decided what goes in, so reviewing it again only wastes tokens. Do not open changed files or run `git diff`, `git show` or any other command that prints their contents. Commands that print only file names and statuses are allowed where a mode below calls for them. Do not run tests, linters or formatters, and do not edit, fix or clean up anything before committing.

This also applies when writing the issue and pull request, and when comparing the feature branch with the source branch. Use commit titles and file names for that comparison.

## Choose the mode from the request

- When the user asks to commit to the current branch, or calls the skill without saying more, use the current branch mode.
- When the user asks to open an issue, a pull request or both, use the issue and pull request mode.

### Current branch mode (default)

Commit to whichever branch is checked out, including the configured source or target branch. Do not create or switch branches, and do not list the changed files.

Use the user's message if they gave one. Otherwise, write a short description from the current conversation or the branch name. Take the ticket number from the branch name or the conversation, and ask for it only if neither has one. Then run this from the repository root:

```bash
git add .
git commit -am "<ticket-key>-<issue-id> # <description>"
```

Report the commit title and stop. Push only when the user asks for it.

### Issue and pull request mode

The request covers the whole path to what the user asked for, including the branch, commit and push that a pull request needs. Do not ask for approval at each step.

1. Stage everything and list the changed files with their status:

   ```bash
   git add .
   git diff --cached --name-status
   ```

2. Work out what the change is about from the paths, the kind of change (added, modified, deleted or renamed), the branch name and the current conversation. Write a specific title and a description that groups related changes by purpose instead of repeating the file list.
3. If the user asked for an issue, create it in the configured `GITHUB_REPOSITORY` with that title and description, and use its number as the ticket number. If they asked only for a pull request, use the issue from the branch name or conversation, and ask for the number if neither has one. If they asked only for an issue, stop here and report its link.
4. If the source branch is checked out, create the feature branch from it with `git switch -c <branch>`, which keeps the staged changes. If a feature branch for this ticket is checked out, stay on it. If the checked out branch belongs to a different ticket, ask the user which branch to use.
5. Commit with the title from step 2:

   ```bash
   git commit -m "<ticket-key>-<issue-id> # <description>"
   ```

6. Push the branch, then open the pull request and update the issue as the GitHub workflow describes. Use the description from step 2 as the body of the pull request.
7. Report the links to the issue and pull request.

File names show where the work happened, but not always what it does or why. Describe only what the available evidence supports, and keep the wording general where it is unclear. Do not open files to fill the gap.

## If something fails

If a command fails, for example because a Git hook rejects the commit, report the error and wait for instructions. Do not bypass the hook or change files to make it pass.
