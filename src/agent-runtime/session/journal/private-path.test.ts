import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ensurePrivateDirectory, setPrivateWindowsAcl, windowsAclScript } from './private-path.js'

const roots: string[] = []
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }) })

async function folder(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'private path ')); roots.push(root)
  return root
}

/** What only an administrator may do, and the machines that run these tests always are one. */
const ADMINISTRATOR = ['SeSecurityPrivilege', 'SeBackupPrivilege', 'SeRestorePrivilege', 'SeTakeOwnershipPrivilege']

/** Gives those rights up for good, so what follows runs as in a person's window. */
const personsWindow = String.raw`$ProgressPreference='SilentlyContinue'; Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class PersonsWindow {
  [StructLayout(LayoutKind.Sequential, Pack = 4)] struct Change { public int Count; public long Right; public int What; }
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, int access, out IntPtr token);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeValue(string system, string name, out long right);
  [DllImport("advapi32.dll")] static extern bool AdjustTokenPrivileges(IntPtr token, bool all, ref Change change, int length, IntPtr before, IntPtr needed);
  public static void Lose(string name) {
    IntPtr token; var change = new Change { Count = 1, What = 4 };
    OpenProcessToken(GetCurrentProcess(), 0x28, out token); LookupPrivilegeValue(null, name, out change.Right);
    AdjustTokenPrivileges(token, false, ref change, 0, IntPtr.Zero, IntPtr.Zero);
  }
}
'@; foreach($right in '${ADMINISTRATOR.join("','")}'){[PersonsWindow]::Lose($right)};
`

function powershell(script: string, target: string): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, SPECRAILS_PRIVATE_PATH: target }
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key]
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { env, encoding: 'utf8', windowsHide: true })
}

describe.runIf(process.platform === 'win32')('private storage on Windows', () => {
  it('is protected on every start in a window without administrator rights', async () => {
    const directory = await folder(), file = path.join(directory, 'sessions.sqlite'); writeFileSync(file, '')
    const rights = powershell(`${personsWindow} whoami /priv`, directory).stdout
    expect(rights).toContain('SeChangeNotifyPrivilege')
    expect(ADMINISTRATOR.filter(right => rights.includes(right))).toEqual([])
    for (const start of ['first', 'second']) for (const target of [directory, file]) {
      const result = powershell(personsWindow + windowsAclScript, target)
      expect(result.status, `${start} start, ${path.basename(target)}: ${result.stderr}`).toBe(0)
    }
  })

  it('lets in the person and the system, and nobody else', async () => {
    const directory = await ensurePrivateDirectory(await folder()), file = path.join(directory, 'sessions.sqlite'); writeFileSync(file, '')
    await setPrivateWindowsAcl(file, directory)
    const rules = (kind: string, target: string): string[] => powershell(`[System.IO.${kind}]::GetAccessControl($env:SPECRAILS_PRIVATE_PATH).GetSecurityDescriptorSddlForm('Access')`, target).stdout.trim().split(/(?=\()/)
    for (const [kind, target, inherited] of [['Directory', directory, 'OICI'], ['File', file, '']] as const) {
      const [head, ...entries] = rules(kind, target)
      expect(head).toMatch(/^D:P/)
      expect(entries.sort()).toEqual([expect.stringMatching(new RegExp(`^\\(A;${inherited};FA;;;(LA|S-1-5-21-[\\d-]+)\\)$`)), `(A;${inherited};FA;;;SY)`])
    }
  })

  it('says in plain words why a path cannot be protected', async () => {
    const root = await folder()
    await expect(setPrivateWindowsAcl(path.join(root, 'not here'), root)).rejects.toThrow(/^Cannot protect private storage: (?!#<|powershell)\S/)
  })
})
