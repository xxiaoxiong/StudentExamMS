import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { computeInstallerChecks } from '../../scripts/lib/acceptance-gates.mjs';

const root = process.cwd();
const toolDir = path.join(root, 'scripts/clean-machine');
const ps1Path = path.join(toolDir, 'run-clean-check.ps1');
const cmdPath = path.join(toolDir, 'run-clean-check.cmd');
const driverPath = path.join(toolDir, 'driver.cjs');
const selftestEvidencePath = path.join(root, 'docs/execution/evidence/installer/clean-environment-selftest-report.json');
const cleanVmEvidencePath = path.join(root, 'docs/execution/evidence/installer/clean-vm-report.json');

function runPsProbeOnly(extraArgs: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', ps1Path, '-ProbeOnly', ...extraArgs
  ], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function baseInstallerInputs() {
  return {
    version: '1.0.1',
    setupSha256: 'sha-setup',
    appAsarSha256: 'sha-asar',
    installerReport: null,
    installerUpgradeReport: null,
    offlineReport: null,
    cleanVmReport: null
  };
}

describe('clean-machine portable acceptance tool', () => {
  it('keeps .ps1 and .cmd strictly ASCII (PowerShell 5.1 ANSI codepage safety) and syntax-valid', () => {
    for (const f of [ps1Path, cmdPath]) {
      const buf = fs.readFileSync(f);
      for (let i = 0; i < buf.length; i++) {
        expect(buf[i], `${path.basename(f)} byte ${i} must be ASCII (<128)`).toBeLessThan(128);
      }
    }
    const ps = [
      '$errs=$null; $tok=$null;',
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$tok, [ref]$errs);`,
      'if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Output $_.Message }; exit 1 }'
    ].join(' ');
    const p = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 30_000 });
    expect(p.status, p.stdout + p.stderr).toBe(0);

    const syntax = spawnSync(process.execPath, ['--check', driverPath], { encoding: 'utf8', timeout: 30_000 });
    expect(syntax.status, syntax.stderr).toBe(0);

    const scriptText = fs.readFileSync(ps1Path, 'utf8');
    const paramBlock = scriptText.slice(scriptText.indexOf('param('), scriptText.indexOf(')', scriptText.indexOf('param(')));
    expect(paramBlock).not.toMatch(/cleanEnvironment|forceClean|assumeClean|skipProbe|overrideClean/i);
  });

  it('ProbeOnly on a development machine computes cleanEnvironment=false and never writes clean-vm-report.json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-probe-unit-'));
    try {
      const normalOut = path.join(tmp, 'probe.json');
      const r1 = runPsProbeOnly(['-Out', normalOut]);
      expect(r1.status, r1.stderr).toBe(0);
      const j1 = JSON.parse(fs.readFileSync(normalOut, 'utf8'));
      expect(j1.probeOnly).toBe(true);
      expect(j1.success).toBe(false);
      expect(j1.reportKind).toBe('dev-machine-selftest');
      expect(j1.cleanEnvironment).toBe(false);
      expect(Array.isArray(j1.environmentProbe.devCommandsOnPath)).toBe(true);
      expect(j1.environmentProbe.devCommandsOnPath.length).toBeGreaterThan(0);
      expect(computeInstallerChecks({ ...baseInstallerInputs(), cleanVmReport: j1 }).cleanVmTested).toBe(false);

      const forbiddenDir = path.join(tmp, 'nested');
      fs.mkdirSync(forbiddenDir);
      const forbiddenOut = path.join(forbiddenDir, 'clean-vm-report.json');
      const r2 = runPsProbeOnly(['-Out', forbiddenOut]);
      expect(r2.status).toBe(4);
      expect(fs.existsSync(forbiddenOut)).toBe(false);
      const sibling = path.join(forbiddenDir, 'clean-environment-selftest-report.json');
      expect(fs.existsSync(sibling)).toBe(true);
      const j2 = JSON.parse(fs.readFileSync(sibling, 'utf8'));
      expect(j2.antiPollution.refusedCleanVmFileName).toBe(true);
      expect(j2.success).toBe(false);
      expect(j2.cleanEnvironment).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it('repository self-test report binds current Setup and passes local checks, yet never satisfies cleanVmTested', () => {
    expect(fs.existsSync(cleanVmEvidencePath)).toBe(false);
    expect(fs.existsSync(selftestEvidencePath)).toBe(true);
    const r = JSON.parse(fs.readFileSync(selftestEvidencePath, 'utf8'));
    expect(r.reportKind).toBe('dev-machine-selftest');
    expect(r.success).toBe(true);
    expect(r.cleanEnvironment).toBe(false);
    expect(r.cleanVmEligible).toBe(false);
    expect(r.probeOnly).toBe(false);
    expect(r.checks).toEqual({ install: true, business: true, offline: true, restore: true });
    expect(r.details.uninstall.databaseByteIdenticalAfterUninstall).toBe(true);
    expect(r.details.offline.nonLoopbackEstablishedTotal).toBe(0);
    expect(r.details.offline.nonLoopbackListeningTotal).toBe(0);

    const setupPath = path.join(root, 'out/make/squirrel.windows/x64', `StudyTrack-${r.testedVersion}-Setup.exe`);
    if (fs.existsSync(setupPath)) {
      const sha = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `(Get-FileHash -LiteralPath '${setupPath.replace(/'/g, "''")}' -Algorithm SHA256).Hash.ToLowerInvariant()`
      ], { encoding: 'utf8', timeout: 60_000 }).stdout.trim().split(/\r?\n/).pop();
      expect(r.artifactSha256).toBe(sha);
    }

    const c = computeInstallerChecks({ ...baseInstallerInputs(), setupSha256: r.artifactSha256, cleanVmReport: r });
    expect(c.cleanVmTested).toBe(false);
    expect(c.cleanVmChecksPassed).toBe(true);
  });
});
