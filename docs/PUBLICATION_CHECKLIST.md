# Before making the repository public

This repository starts with fresh history containing only the release-preparation source. It has no ancestry relationship to the original private repository and contains no deployment credentials. Visibility is intentionally private; the owner will change it manually.

- [ ] Review the staged/tracked files and all branches/tags for credentials, account identifiers, media, local paths and accidental private information. Run Gitleaks against the complete Git history; do not rely only on `.gitignore`.
- [ ] Confirm old bot tokens and user sessions from the historical private source were revoked. Fresh history prevents copying them into this repo but does not revoke credentials in other copies.
- [ ] Confirm ownership and permission to publish all project code under MIT. Review third-party notices and dependencies, including their transitive licenses.
- [x] Describe the current behavior of story saving protection in the README.
- [ ] Test setup from a fresh clone with your own separate credentials and a unique preview Worker. Verify phone-code and two-step authentication manually; unit/CI tests cannot verify every real login challenge.
- [ ] Confirm all GitHub Actions checks pass. Builds/tests must not require production credentials, and workflows must not deploy.
- [ ] Review the beta Cloudflare tooling and pinned teleproto compatibility adapter; keep their limitations explicit in release notes.
- [ ] Enable GitHub private vulnerability reporting and available secret-scanning/push-protection features; configure branch protection for main and require CI where supported by your plan.
- [ ] Review README, SECURITY, CONTRIBUTING, issue templates and operator privacy guidance. Choose support expectations and a release version.
- [ ] Review the repository's issues, Actions logs and artifacts as well as the source before changing visibility.
- [ ] Make this repository public manually in GitHub settings when ready. Do not change the original private repository's visibility or deployment as part of this step.
