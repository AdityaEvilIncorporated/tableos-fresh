# Release checklist (owner)

- [ ] All CI checks green on `main` (unit, acceptance, browser, Windows build).
- [ ] The owner (or their CA) reviews a sample GST invoice: format, GSTIN/FSSAI lines, CGST and SGST split, tax rates, invoice numbering per outlet and financial year.
- [ ] The owner runs the hardware test checklist (`docs/hardware-test-checklist.md`) on a Windows PC and, when available, a network printer.
- [ ] `npx go-live ... ` dry run reviewed (resources and monthly cost), then `--apply` with the billing account and project.
- [ ] Admin setup link used; admin signs in with the authenticator code.
- [ ] Smoke checks pass: `npx go-live smoke --url <live url>`.
- [ ] Windows installer points at the live URL.
