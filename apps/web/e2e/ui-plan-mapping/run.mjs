import { actionName } from "../action-name.mjs";
// Local real-component rendering with synthetic transport. NOT hosted acceptance.
/* global document, innerWidth -- evaluated only in the local fixture browser */
import { createRequire } from "node:module";
import { readFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import assert from "node:assert/strict";
const web = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const require = createRequire(path.join(web, "package.json"));
const viteRequire = createRequire(createRequire(require.resolve("vitest")).resolve("vite"));
const { build } = viteRequire("esbuild"), { chromium } = require("@playwright/test");
const identityOnly = process.argv.includes("--identity-mapping-only");
const manualOnly = process.argv.includes("--identity-plan-only");
const outputPrefix = path.join(web, manualOnly ? "../../.local/identity-manual-plan-ui-" : identityOnly ? "../../.local/identity-manual-mapping-ui-" : "../../.local/ui-plan-mapping-");
await mkdir(path.dirname(outputPrefix), { recursive: true });
const output = await mkdtemp(outputPrefix);
console.log(`Fresh retained evidence: ${output}`);
const boundary = path.join(web, "e2e/ui-plan-mapping/boundaries.jsx");
const result = await build({
  entryPoints: [path.join(web, "e2e/ui-plan-mapping/fixture.jsx")], outfile: path.join(output, "fixture.js"), bundle: true, write: false, jsx: "automatic", platform: "browser",
  nodePaths: [path.join(web, "node_modules")], alias: { "@": web },
  plugins: [{ name: "synthetic-transport-only", setup(builder) {
    builder.onLoad({ filter: /test-plans[\\/]page\.tsx$/ }, async ({ path: sourcePath }) => ({ contents: await readFile(sourcePath, "utf8") + "\nexport { ManualPlanCreate };", loader: "tsx" }));
    builder.onResolve({ filter: /^(next\/navigation|@clerk\/nextjs|.*\/trpcReact|\.\/CaseCustomFields)$/ }, () => ({ path: boundary }));
    builder.onResolve({ filter: /^next\/link$/ }, () => ({ path: path.join(web, "e2e/ui-workbench/link-boundary.tsx") }));
  } }],
});
const css = (await readFile(path.join(web, "app/globals.css"), "utf8")).replace(/^@import[^\r\n]+\r?\n/, "") + "\n" + await readFile(path.join(web, "app/workbench.css"), "utf8");
const server = createServer((req, res) => {
  if (req.url === "/bundle.js") { res.setHeader("Content-Type", "application/javascript"); res.end(result.outputFiles[0].text); }
  else { res.setHeader("Content-Type", "text/html"); res.end(`<!doctype html><html data-theme="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>`); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
page.setDefaultTimeout(10000);
const errors = [];
page.on("pageerror", error => errors.push(error.message));
await page.route("**/*", route => route.request().url().startsWith(origin) ? route.continue() : route.abort());
const visible = locator => locator.waitFor({ state: "visible" });
try {
  if (manualOnly) {
    for (const theme of ["dark", "light"]) {
      await page.goto(`${origin}/?screen=manual`);
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; localStorage.removeItem("plan-revoked"); }, theme);
      await page.getByLabel("Plan name", { exact: true }).fill(`Scoped synthetic ${theme} plan`);
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: path.join(output, `plan-${theme}.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: path.join(output, `plan-narrow-${theme}.png`), fullPage: true });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.getByRole("button", { name: "Create test plan", exact: true }).click();
      await visible(page.getByText("Test plan created.", { exact: true }));
      assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("manual-plan-created"))).name, `Scoped synthetic ${theme} plan`);
      await page.evaluate(() => localStorage.setItem("plan-revoked", "true"));
      await page.reload();
      await visible(page.getByRole("button", { name: "Refresh access", exact: true }));
      assert.equal(await page.getByLabel("Plan name", { exact: true }).count(), 0);
      await page.evaluate(() => localStorage.removeItem("plan-revoked"));
      await page.getByRole("button", { name: "Refresh access", exact: true }).click();
      await visible(page.getByLabel("Plan name", { exact: true }));
    }
    assert.deepEqual(errors, []);
    await writeFile(path.join(output, "evidence.json"), JSON.stringify({ source: "actual ManualPlanCreate and scoped action hook with synthetic transport", hostedAcceptance: false,
      checks: ["custom plans.write without native editor", "explicit create acknowledgement", "revoked permission hidden", "refresh restores current access", "dark/light 1280/390"], errors }, null, 2));
    console.log("PASS: scoped manual plan creation UI; not hosted/provider acceptance");
  } else if (identityOnly) {
    for (const theme of ["dark", "light"]) {
      await page.goto(`${origin}/?screen=architecture&identity`);
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; localStorage.removeItem("mapping-revoked"); }, theme);
      await page.getByLabel("Diagram", { exact: true }).setInputFiles({ name: "synthetic-checkout.puml", mimeType: "text/plain", buffer: Buffer.from("@startuml\ncomponent CheckoutAPI\n@enduml") });
      await page.getByRole("button", { name: "Inspect diagram", exact: true }).click();
      await visible(page.getByRole("heading", { name: "Components & interactions" }));
      assert.equal(await page.getByRole("button", { name: "Save architecture version", exact: true }).count(), 0);
      await page.locator(".architecture-ai-options summary").click();
      assert.equal(await page.getByRole("button", { name: "Analyze architecture", exact: true }).isDisabled(), true);
      await page.locator(".architecture-ai-options summary").click();
      await page.getByRole("button", { name: "Existing-test mappings", exact: true }).click();
      await page.getByLabel("Test case", { exact: true }).selectOption("case-checkout");
      await page.getByLabel("Component or interaction", { exact: true }).selectOption("checkout");
      await page.getByRole("button", { name: "Link test", exact: true }).click();
      await visible(page.getByText("Test link saved. No AI credits used.", { exact: true }));
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.screenshot({ path: path.join(output, `manual-${theme}.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: path.join(output, `manual-narrow-${theme}.png`), fullPage: true });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.evaluate(() => localStorage.setItem("mapping-revoked", "true"));
      await page.reload();
      await page.getByLabel("Diagram", { exact: true }).setInputFiles({ name: "synthetic-checkout.puml", mimeType: "text/plain", buffer: Buffer.from("@startuml\ncomponent CheckoutAPI\n@enduml") });
      await page.getByRole("button", { name: "Inspect diagram", exact: true }).click();
      await page.getByRole("button", { name: "Existing-test mappings", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "Link test", exact: true }).count(), 0);
      await page.setViewportSize({ width: 1280, height: 900 });
      // The merged bulk uploader must never treat manual map permission as
      // native editor/save or AI authority, even when opening its preview.
      await page.evaluate(() => localStorage.removeItem("mapping-revoked"));
      await page.goto(`${origin}/?screen=architecture&identity&bulk`);
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await page.getByLabel("Diagram", { exact: true }).setInputFiles(["bulk-first.puml", "bulk-second.puml"].map(name => ({
        name, mimeType: "text/plain", buffer: Buffer.from("@startuml\ncomponent Synthetic\n@enduml"),
      })));
      const queue = page.getByRole("region", { name: "Bulk architecture upload", exact: true });
      await queue.getByRole("button", { name: "Inspect selected diagrams", exact: true }).click();
      await visible(queue.getByRole("button", { name: "Open preview for bulk-second.puml", exact: true }));
      assert.equal(await queue.getByRole("button", { name: "Save reviewed versions", exact: true }).isDisabled(), true);
      assert.equal(await queue.getByText("Editor access is required to save this version.", { exact: true }).count(), 2);
      await queue.getByRole("button", { name: "Open preview for bulk-first.puml", exact: true }).click();
      assert.equal(await page.getByRole("button", { name: "Save architecture version", exact: true }).count(), 0);
      await page.locator(".architecture-ai-options summary").click();
      assert.equal(await page.getByRole("button", { name: "Analyze architecture", exact: true }).isDisabled(), true);
      await page.locator(".architecture-ai-options summary").click();
      await page.getByRole("button", { name: "Existing-test mappings", exact: true }).click();
      await page.getByLabel("Test case", { exact: true }).selectOption("case-checkout");
      await page.getByLabel("Component or interaction", { exact: true }).selectOption("checkout");
      await page.getByRole("button", { name: "Link test", exact: true }).click();
      await visible(page.getByText("Test link saved. No AI credits used.", { exact: true }));
      await page.getByText("Synthetic transport evidence", { exact: true }).click();
      const deniedBulk = JSON.parse(await page.getByTestId("transport-evidence").innerText());
      assert.deepEqual(deniedBulk.uploadPreviews, ["bulk-first.puml", "bulk-second.puml", "bulk-first.puml"], "Link acknowledgement refreshes the selected preview without a standalone save");
      assert.equal(deniedBulk.standaloneSaveAttempts, 0);
      assert.equal(deniedBulk.analysisAttempts, 0);
      assert.equal(deniedBulk.retainedUploadCount, 0);
      assert.equal(deniedBulk.decisions.length, 1);
      assert.equal(deniedBulk.savedSource, true);
      await page.getByText("Synthetic transport evidence", { exact: true }).click();
      await page.screenshot({ path: path.join(output, `bulk-denied-${theme}.png`), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.screenshot({ path: path.join(output, `bulk-denied-narrow-${theme}.png`), fullPage: true });
    }
    assert.deepEqual(errors, []);
    await writeFile(path.join(output, "evidence.json"), JSON.stringify({ source: "actual ArchitectureWorkbench with synthetic transport", hostedAcceptance: false,
      checks: ["scoped manual mapping with canSpend=false", "source retained", "AI and standalone document save unavailable", "permission revocation hides mapping controls", "combined identity and bulk previews retain manual linking but attempt zero standalone saves or analysis", "dark/light 1280/390"], errors }, null, 2));
    console.log("PASS: scoped manual architecture mapping UI; not hosted/provider acceptance");
  } else {
  await page.goto(`${origin}/?controlled`);
  await page.getByRole("button", { name: actionName("Configure cases"), exact: true }).click();
  await visible(page.getByRole("heading", { name: "Available tests" }));
  await page.getByRole("checkbox", { name: /SYN-01/ }).check();
  await page.getByRole("checkbox", { name: /SYN-02/ }).check();
  await page.getByRole("button", { name: actionName("Move test 2 up"), exact: true }).click();
  assert.match(await page.locator(".plan-selected-cases li").first().innerText(), /SYN-02/);
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Desktop Chrome · synthetic");
  await page.getByRole("textbox", { name: "Platform", exact: true }).fill("Web");
  await page.getByRole("textbox", { name: "Environment", exact: true }).fill("Synthetic verification");
  await page.screenshot({ path: path.join(output, "plan-selection-dark.png"), fullPage: true });
  await page.getByRole("button", { name: actionName("Close"), exact: true }).click();
  await page.getByRole("button", { name: actionName("Switch theme", false) }).click();
  await page.getByRole("button", { name: actionName("Configure cases"), exact: true }).click();
  assert.equal(await page.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Desktop Chrome · synthetic");
  await page.screenshot({ path: path.join(output, "plan-selection-light.png"), fullPage: true });
  await page.getByRole("checkbox", { name: "I reviewed the selected tests and configurations." }).check();
  await page.getByRole("button", { name: actionName("Save plan"), exact: true }).click();
  await visible(page.getByText("Saving plan…", { exact: true }));
  assert.equal(await page.getByRole("button", { name: actionName("Retry save"), exact: true }).count(), 0, "No retry offered while the response is in flight");
  // Close/reopen keeps the exact pending request, without a second mutation.
  await page.getByRole("button", { name: actionName("Close"), exact: true }).click();
  await page.getByRole("button", { name: actionName("Configure cases"), exact: true }).click();
  await visible(page.getByText("Saving plan…", { exact: true }));
  await page.getByRole("button", { name: actionName("Close"), exact: true }).click();
  await page.getByRole("button", { name: actionName("Lose synthetic response"), exact: true }).click();
  await page.getByRole("button", { name: actionName("Configure cases"), exact: true }).click();
  await visible(page.getByRole("button", { name: actionName("Retry save"), exact: true }));
  await page.getByRole("button", { name: actionName("Retry save"), exact: true }).click();
  await visible(page.getByText("Saving plan…", { exact: true }));
  // Transport-only control is outside native modality. Dispatch its synthetic
  // response, not a user action through the inert background.
  await page.getByRole("button", { name: actionName("Deliver synthetic response"), exact: true }).dispatchEvent("click");
  await visible(page.getByText("Plan selection and configurations saved.", { exact: true }));
  await page.getByRole("button", { name: actionName("Reload saved selection"), exact: true }).click();
  await visible(page.getByRole("heading", { name: "Available tests" }));
  assert.match(await page.locator(".plan-selected-cases li").first().innerText(), /SYN-02/);
  assert.equal(await page.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Desktop Chrome · synthetic");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(output, "plan-selection-narrow.png"), fullPage: true });
  assert.ok(await page.locator(".modal-panel").evaluate(el => el.scrollWidth <= el.clientWidth + 1), "Plan dialog has no horizontal overflow");
  await page.getByRole("button", { name: actionName("Close"), exact: true }).click();
  await page.getByText("Synthetic transport evidence", { exact: true }).click();
  const evidence = JSON.parse(await page.getByTestId("transport-evidence").innerText());
  assert.equal(evidence.saveCount, 1);
  assert.equal(evidence.sentRequests.length, 2);
  assert.deepEqual(evidence.sentRequests[0], evidence.sentRequests[1], "Unknown outcome retries the identical request");
  assert.deepEqual(evidence.template.testCaseIds, ["case-retry", "case-checkout"]);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${origin}/?screen=architecture&controlled`);
  await page.getByLabel("Diagram", { exact: true }).setInputFiles({ name: "synthetic-checkout.puml", mimeType: "text/plain", buffer: Buffer.from("@startuml\ncomponent CheckoutAPI\n@enduml") });
  await page.getByRole("button", { name: actionName("Inspect diagram"), exact: true }).click();
  await visible(page.getByRole("heading", { name: "Components & interactions" }));
  await page.getByRole("button", { name: actionName("Existing-test mappings"), exact: true }).click();
  await page.getByLabel("Test case", { exact: true }).selectOption("case-checkout");
  await page.getByLabel("Component or interaction", { exact: true }).selectOption("checkout");
  await page.getByRole("button", { name: actionName("Link test"), exact: true }).click();
  await visible(page.getByText("Saving test link…", { exact: true }));
  assert.equal(await page.getByRole("button", { name: actionName("Retry link save"), exact: true }).count(), 0);
  await page.getByRole("button", { name: actionName("Lose synthetic response"), exact: true }).click();
  await page.getByRole("button", { name: actionName("Retry link save"), exact: true }).click();
  await visible(page.getByText("Saving test link…", { exact: true }));
  await page.getByRole("button", { name: actionName("Deliver synthetic response"), exact: true }).click();
  await visible(page.getByText("Test link saved. No AI credits used.", { exact: true }));
  await page.screenshot({ path: path.join(output, "architecture-mapping-dark.png"), fullPage: true });
  await page.getByRole("button", { name: actionName("Switch theme", false) }).click();
  await page.screenshot({ path: path.join(output, "architecture-mapping-light.png"), fullPage: true });
  await page.getByRole("button", { name: actionName("Architecture"), exact: true }).click();
  await page.screenshot({ path: path.join(output, "architecture-map-light.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: actionName("Existing-test mappings"), exact: true }).click();
  await page.screenshot({ path: path.join(output, "architecture-mapping-narrow.png"), fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Architecture screen has no horizontal overflow");
  await page.getByText("Synthetic transport evidence", { exact: true }).click();
  const mappings = JSON.parse(await page.getByTestId("transport-evidence").innerText());
  assert.equal(mappings.decisions.length, 1); assert.equal(mappings.savedSource, true);
  assert.equal(mappings.sentRequests.length, 2);
  assert.deepEqual(mappings.sentRequests[0], mappings.sentRequests[1], "Manual mapping retry preserves source, scope and request identity");
  await page.goto(`${origin}/?screen=architecture&bulk`);
  const queue = page.getByRole("region", { name: "Bulk architecture upload", exact: true });
  const diagram = name => ({ name, mimeType: "text/plain", buffer: Buffer.from("@startuml\ncomponent Synthetic\n@enduml") });
  await page.getByLabel("Diagram", { exact: true }).setInputFiles([
    diagram("bulk-first.puml"), diagram("bulk-second.puml"),
    { name: "too-large.svg", mimeType: "image/svg+xml", buffer: Buffer.alloc(1_000_001, 32) },
    { name: "bad-encoding.puml", mimeType: "text/plain", buffer: Buffer.from([0xff, 0xfe, 0xff]) },
    diagram("unsupported.txt"),
  ]);
  await visible(queue);
  assert.equal(await queue.getByRole("button", { name: actionName("Save reviewed versions"), exact: true }).isEnabled(), false);
  await queue.getByRole("button", { name: actionName("Inspect selected diagrams"), exact: true }).click();
  await visible(queue.getByRole("button", { name: actionName("Save 2 reviewed versions"), exact: true }));
  assert.equal(await queue.getByRole("alert").count(), 3);
  await page.getByText("Synthetic transport evidence", { exact: true }).click();
  const inspectedUploads = JSON.parse(await page.getByTestId("transport-evidence").innerText());
  assert.deepEqual(inspectedUploads.uploadPreviews, ["bulk-first.puml", "bulk-second.puml"]);
  assert.equal(inspectedUploads.uploadSaves.length, 0, "Inspection never saves or starts analysis");
  await queue.getByRole("button", { name: actionName("Save 2 reviewed versions"), exact: true }).click();
  await visible(queue.getByText("Synthetic lost save acknowledgement", { exact: true }));
  await queue.getByRole("button", { name: actionName("Save 1 reviewed version"), exact: true }).click();
  await visible(page.getByText("Reviewed versions saved. No AI processing or sharing was started.", { exact: true }));
  await page.getByText("Synthetic transport evidence", { exact: true }).click();
  await page.getByText("Synthetic transport evidence", { exact: true }).click();
  const savedUploads = JSON.parse(await page.getByTestId("transport-evidence").innerText());
  assert.equal(savedUploads.retainedUploadCount, 2);
  assert.equal(savedUploads.uploadSaves.length, 3);
  assert.deepEqual(savedUploads.uploadSaves[1], savedUploads.uploadSaves[2], "Lost acknowledgement retry retains the identical document");
  await page.getByText("Synthetic transport evidence", { exact: true }).click();
  await page.screenshot({ path: path.join(output, "architecture-bulk-dark.png"), fullPage: true });
  await page.getByRole("button", { name: actionName("Switch theme", false) }).click();
  await page.screenshot({ path: path.join(output, "architecture-bulk-light.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(output, "architecture-bulk-narrow.png"), fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Bulk diagram upload has no horizontal overflow");
  await page.getByLabel("Diagram", { exact: true }).setInputFiles(Array.from({ length: 21 }, (_, index) => diagram(`limit-${index}.puml`)));
  await visible(page.getByText("Choose up to 20 diagrams at a time. No files were inspected or saved.", { exact: true }));
  assert.equal(await queue.count(), 0, "An over-capacity selection is rejected as a whole");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${origin}/?screen=projects`);
  await visible(page.getByRole("heading", { name: "Projects", exact: true }));
  assert.equal(await page.locator(".project-card").count(), 4);
  await page.screenshot({ path: path.join(output, "projects-dark.png"), fullPage: true });
  await page.getByRole("button", { name: actionName("Edit Checkout platform"), exact: true }).focus();
  await visible(page.getByRole("tooltip"));
  await page.keyboard.press("Escape");
  await page.getByRole("textbox", { name: "Find a project" }).fill("inventory");
  assert.equal(await page.locator(".project-card").count(), 1);
  await page.getByRole("textbox", { name: "Find a project" }).fill("");
  await page.getByRole("button", { name: actionName("Switch theme", false) }).click();
  await page.screenshot({ path: path.join(output, "projects-light.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(output, "projects-narrow.png"), fullPage: true });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "Project selector has no horizontal overflow");
  // The real creation page must receive both public and workspace catalog contracts.
  await page.getByRole("button", {name:"New project",exact:true}).click();
  const creation = page.getByRole("dialog", {name:"Set up a project"});
  await creation.getByRole("textbox",{name:"Project name",exact:true}).fill("Synthetic rights project");
  await creation.getByRole("button",{name:"Continue",exact:true}).click();
  await creation.getByRole("button",{name:"Lab bench",exact:true}).click();
  await creation.getByRole("button",{name:"Continue",exact:true}).click();
  await creation.getByRole("button",{name:"Continue",exact:true}).click();
  const standards=creation.getByRole("group",{name:"Standards and rights to review",exact:true});
  const publicRights=standards.getByRole("checkbox",{name:/Music and performance rights.*synthetic-1/});
  const customRights=standards.getByRole("checkbox",{name:/Music and performance rights.*workspace-1/});
  await visible(publicRights); await visible(customRights);
  assert.equal(await standards.getByRole("checkbox",{name:/Unowned legacy/}).count(),0,"Unowned definitions are not offered as workspace-owned");
  await publicRights.check(); await customRights.check();
  await standards.getByRole("searchbox",{name:"Search options"}).fill("workspace-1");
  assert.equal(await customRights.isChecked(),true);
  await visible(standards.getByText("Selected outside this filter:",{exact:false}));
  await standards.getByRole("button",{name:"Clear filters",exact:true}).click();
  assert.equal(await publicRights.isChecked(),true);
  await page.screenshot({path:path.join(output,"projects-compliance-picker-narrow.png"),fullPage:true});
  await creation.getByRole("button",{name:"Continue",exact:true}).click();
  await visible(creation.getByText("2 assurance need(s)",{exact:false}));
  await creation.getByRole("button",{name:"Back",exact:true}).click();
  assert.equal(await publicRights.isChecked(),true);assert.equal(await customRights.isChecked(),true);
  await creation.getByRole("button",{name:"Continue",exact:true}).click();
  await creation.getByRole("button",{name:"Create project",exact:true}).click();
  await creation.waitFor({state:"hidden"});
  await page.getByText("Synthetic transport evidence",{exact:true}).click();
  const projectEvidence=JSON.parse(await page.getByTestId("transport-evidence").innerText());
  assert.ok(projectEvidence.complianceReads.some(r=>r.route==="catalog"));
  assert.ok(projectEvidence.complianceReads.some(r=>r.route==="listFrameworks"&&r.input.organizationId==="synthetic-org"));
  assert.equal(projectEvidence.projectCreations.length,1);
  assert.deepEqual(projectEvidence.projectCreations[0].qualityProfile.complianceNeeds,["Music and performance rights","saved:synthetic-owned-framework"]);
  assert.deepEqual(projectEvidence.projectRoutes,["/projects/synthetic-created/compliance?setup=1"]);
  await page.goto(`${origin}/?screen=repositories`);
  await visible(page.getByText("No connected repositories in this batch.", { exact: true }));
  assert.equal(await page.getByRole("heading", { name: "Repository releases", exact: true }).count(), 1);
  const refreshButton = page.getByRole("button", { name: actionName("Refresh repository releases"), exact: true });
  await refreshButton.click();
  assert.ok((await refreshButton.boundingBox()).width < 300, "Refresh stays content-sized on narrow screens");
  await page.setViewportSize({ width: 1440, height: 1000 });
  assert.ok((await refreshButton.boundingBox()).width < 300, "Refresh stays content-sized on wide screens");
  assert.deepEqual(errors, []);
  const report = { source: "actual PlanTemplateEditor, ArchitectureWorkbench, ProjectsPage and RepositoryReleaseDiscovery with synthetic transport", hostedAcceptance: false, checks: ["case selection, reordering, exact save and reload", "close/reopen retains draft and in-flight request", "pending versus lost-response display, identical retry and one commit", "two themes and 390px layout", "manual mapping retains link and source without AI", "bulk diagrams enforce per-file size, encoding and format before preview", "bulk preview never writes; partial save acknowledgement retries identical content without duplicate retention", "compact project selector, search and keyboard tooltips", "creation public/workspace catalog hooks, selection retention, exact custom IDs and compliance continuation", "single embedded release heading and content-sized refresh"], errors };
  await writeFile(path.join(output, "evidence.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
  }
} catch (error) {
  await page.screenshot({ path: path.join(output, "failure.png"), fullPage: true });
  console.error(JSON.stringify({ errors, body: await page.locator("body").innerText() }));
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
