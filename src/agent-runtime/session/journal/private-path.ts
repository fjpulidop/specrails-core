import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { runCliProcess } from '../../cli-process.js'

export class PersistenceError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'PersistenceError' }
}

/**
 * Leaves the path to the person and the system alone, and checks it. It calls .NET and
 * not `Set-Acl`: once a path is protected, that cmdlet asks for the right to write audit
 * rules, which a window without administrator rights does not have, so every start after
 * the first one failed. The reason of a failure goes out as plain UTF-8; PowerShell would
 * wrap it in XML.
 */
export const windowsAclScript = String.raw`$ErrorActionPreference='Stop'; $target=$env:SPECRAILS_PRIVATE_PATH;
try {
 $sid=[System.Security.Principal.SecurityIdentifier]; $me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User; $allowed=@($me,$sid::new('S-1-5-18'));
 if([System.IO.File]::Exists($target)){$store=[System.IO.File]; $acl=[System.Security.AccessControl.FileSecurity]::new(); $inherit='None'}
 else{$store=[System.IO.Directory]; $acl=[System.Security.AccessControl.DirectorySecurity]::new(); $inherit='ContainerInherit, ObjectInherit'};
 if($store::GetAccessControl($target,'Owner').GetOwner($sid) -ne $me){$acl.SetOwner($me)};
 $acl.SetAccessRuleProtection($true,$false);
 foreach($who in $allowed){$acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($who,'FullControl',$inherit,'None','Allow'))};
 $store::SetAccessControl($target,$acl);
 $actual=$store::GetAccessControl($target,'Owner, Access');
 if($actual.GetOwner($sid) -ne $me -or !$actual.AreAccessRulesProtected){throw 'Private directory owner/protection mismatch'};
 foreach($entry in $actual.GetAccessRules($true,$true,$sid)){
  if($entry.IdentityReference -notin $allowed -or $entry.AccessControlType -ne 'Allow'){throw 'Private directory grants broad access'}
 }
} catch {
 $why=[System.Text.Encoding]::UTF8.GetBytes($_.Exception.GetBaseException().Message); $out=[System.Console]::OpenStandardError();
 $out.Write($why,0,$why.Length); $out.Flush(); exit 1
}`

// A cold `powershell.exe` has taken more than 30 s on a loaded windows-latest
// runner (run 39675761584). The bound only protects against a hung PowerShell; a
// slow one must not fail closed storage creation, so it gets the same headroom
// as other Windows cold starts.
const WINDOWS_ACL_TIMEOUT_MS = 120_000

export async function setPrivateWindowsAcl(target: string, cwd: string): Promise<void> {
  const env = { ...process.env, SPECRAILS_PRIVATE_PATH: target }
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete (env as NodeJS.ProcessEnv)[key]
  const result = await runCliProcess({ command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsAclScript, 'utf16le').toString('base64')] },
    { cwd, timeoutMs: WINDOWS_ACL_TIMEOUT_MS, env })
  if (result.exitCode !== 0) throw new PersistenceError('private_storage_unavailable', `Cannot protect private storage: ${result.stderr.trim().slice(0, 2000) || `powershell.exe ended with code ${result.exitCode}`}`)
}

/** This directory belongs to one run. Never apply this to the user's repository root. */
export async function ensurePrivateDirectory(directory: string): Promise<string> {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (lstatSync(directory).isSymbolicLink()) throw new PersistenceError('unsafe_storage_path', 'A private storage directory cannot be a symbolic link')
  const resolved = realpathSync(directory)
  if (process.platform === 'win32') {
    await setPrivateWindowsAcl(resolved, resolved)
  } else chmodSync(resolved, 0o700)
  return resolved
}

/** Storage adapters use this before opening SQLite; reads never alter permissions. */
export async function privateSqlitePath(filename: string, options: { create?: boolean; readOnly?: boolean } = {}): Promise<string> {
  const absolute = path.resolve(filename)
  if (!options.create && !existsSync(absolute)) throw new PersistenceError('run_not_found', 'The database does not exist')
  if (options.create && existsSync(absolute)) throw new PersistenceError('run_exists', 'The database already exists')
  if (options.readOnly && options.create) throw new PersistenceError('invalid_arguments', 'Read-only mode cannot create a database')
  const parentPath = path.dirname(absolute)
  if (options.readOnly && lstatSync(parentPath).isSymbolicLink()) throw new PersistenceError('unsafe_storage_path', 'A private storage directory cannot be a symbolic link')
  const parent = options.readOnly ? realpathSync(parentPath) : await ensurePrivateDirectory(parentPath)
  const target = path.join(parent, path.basename(absolute))
  if (existsSync(target)) {
    const info = lstatSync(target)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new PersistenceError('unsafe_storage_path', 'Engine database must be a regular unlinked file')
  }
  if (options.create) {
    const fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600)
    closeSync(fd)
  }
  if (!options.readOnly) {
    if (process.platform !== 'win32') chmodSync(target, 0o600)
    else await setPrivateWindowsAcl(target, parent)
  }
  return target
}
