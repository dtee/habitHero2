# Agent instructions for Habit Hero

Standing rules for AI agents working in this repository. They apply to every
change, not to one task.

## 1. Always commit on `main`

Do the work directly on `main`. No work branch, no pull-request step.

```bash
git add <the files this change owns>   # never `git add -A`
git commit -m "<type>: <short what>"
```

Stage exactly the files the change owns. Never stage `.env` or secrets.

## 2. Always push to `main` without asking first

After every commit, push it. No approval needed.

```bash
git push origin main
```

This is standing permission from the repo owner, given 2026-12-21. It covers
pushes of `main` only. It does **not** cover:

- force pushes (`--force`, `--force-with-lease`) — ask every time;
- pushing a tag — a tag push starts the GHCR image build and publish (see
  `.github/workflows/docker-build-push.yml`), so it is its own decision;
- deleting a branch, local or remote.

## 3. Version bumps happen only on the owner's command

Never bump a version on your own initiative. When the owner asks for a version
update, do all of this in order:

### 3a. Bump the app version and tag

```bash
scripts/bump-version.sh patch          # or: minor | major | 1.2.3
scripts/bump-version.sh patch --push   # also pushes the tag
```

The script bumps `version` in `package.json`, `server/package.json` and
`web/package.json`, commits `chore: release v<new>`, and creates the git tag
`v<new>`. Run the tests before tagging:

```bash
npm test
npm run build
```

### 3b. Publish the image tag

`git push origin main` publishes the image as
`ghcr.io/dtee/habit-hero2:<package.json version>` through the `main` branch
push trigger. Pushing the `v<new>` tag publishes the same image under the
release tag.

```bash
git push origin main
git push origin v<new>          # only if the release tag should publish
```

### 3c. Deploy: bump the image tag in the deployment repo

File: `/home/dtee/git/argo-home-lab/app-templates/habit/habit-hero/values.yaml`
(note: `values.yaml`, not `values.yml`).

Set the image tag to the new version, then commit and push so ArCD picks it up:

```yaml
image:
  repository: ghcr.io/dtee/habit-hero2
  tag: "<new-version>"        # no leading "v"
```

```bash
cd /home/dtee/git/argo-home-lab
git add app-templates/habit/habit-hero/values.yaml
git commit -m "chore: bump habit-hero image to <new-version>"
git push origin master        # this repo's default branch is `master`
```

### 3d. Validate the deployment

The app runs in namespace `app` on node `luna2`; ArCD watches this repo.

The deployment is `helm-luna-habit-hero` in namespace `app`. Its pod label is
`app.kubernetes.io/name=helm-luna-habit-hero` (not `habit-hero`).

```bash
kubectl -n app get pods -l app.kubernetes.io/name=helm-luna-habit-hero -o wide
kubectl -n app rollout status deploy/helm-luna-habit-hero --timeout=180s
kubectl -n app get deploy helm-luna-habit-hero \
  -o jsonpath='{.spec.template.spec.containers[0].image}{"\n"}'
```

Wait for the pod to report the **new** image tag and reach `1/1 Running`.
If it does not, read the events and the logs before reporting anything:

```bash
kubectl -n app describe pod -l app.kubernetes.io/name=helm-luna-habit-hero | tail -30
kubectl -n app logs deploy/helm-luna-habit-hero --tail=50
```

Report the real result. If ArCD has not synced or the rollout is stuck, say so
plainly instead of calling it deployed.

## 4. Report honestly

Say what actually ran and what actually passed. A push that failed, a test that
failed, or a rollout that did not converge is reported as a failure with its
real output — never as success.

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in `dtee/habitHero2`, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Five canonical triage roles using the default label strings. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
