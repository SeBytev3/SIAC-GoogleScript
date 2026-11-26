'use strict';

const { execFile, execFileSync } = require('node:child_process');
const { win32 } = require('node:path');
const { promisify } = require('node:util');
const { evidenceError } = require('./evidence-validation.cjs');

const SYSTEM = 'S-1-5-18';
const ADMINISTRATORS = 'S-1-5-32-544';
const FULL_CONTROL = 0x1f01ff;
const ROOT_FLAGS = 0x03; // ObjectInherit | ContainerInherit
const FILE_FLAGS = 0x10; // Inherited
const SID = /^S-1-\d+(?:-\d+){1,15}$/;

// Fixed script. Paths travel only as environment data, and commands
// always use -LiteralPath. No access rule or owner of an existing object is set.
const COMMAND = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = $env:SIAC_EVIDENCE_ACL_PATH
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($env:SIAC_EVIDENCE_ACL_CREATE -eq '1' -and -not (Test-Path -LiteralPath $root)) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
public static class SiacEvidencePrivateDirectory {
  [StructLayout(LayoutKind.Sequential)]
  private struct SecurityAttributes {
    public int Length;
    public IntPtr Descriptor;
    public int InheritHandle;
  }
  [DllImport("kernel32.dll", EntryPoint="CreateDirectoryW", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  private static extern bool CreateDirectory(string path, ref SecurityAttributes attributes);
  public static int Create(string path, string sddl) {
    var descriptor = new RawSecurityDescriptor(sddl);
    var binary = new byte[descriptor.BinaryLength];
    descriptor.GetBinaryForm(binary, 0);
    var pin = GCHandle.Alloc(binary, GCHandleType.Pinned);
    try {
      var attrs = new SecurityAttributes {
        Length = Marshal.SizeOf(typeof(SecurityAttributes)),
        Descriptor = pin.AddrOfPinnedObject()
      };
      return CreateDirectory(path, ref attrs) ? 0 : Marshal.GetLastWin32Error();
    } finally { pin.Free(); }
  }
}
'@
  $sddl = 'O:' + $sid + 'D:P(A;OICI;FA;;;' + $sid + ')(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
  $status = [SiacEvidencePrivateDirectory]::Create($root, $sddl)
  if ($status -ne 0 -and $status -ne 183) { throw "No se pudo crear un directorio con DACL protegida: $status" }
}
function Read-SiacDescriptor($item) {
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Reparse point no admitido' }
  $sections = [System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner
  $acl = $item.GetAccessControl($sections)
  $raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  $rules = @(
    foreach ($ace in $raw.DiscretionaryAcl) {
      if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback) { throw 'ACE no verificable' }
      @{ sid = $ace.SecurityIdentifier.Value; type = [int]$ace.AceType; flags = [int]$ace.AceFlags; mask = $ace.AccessMask }
    }
  )
  @{
    owner = $raw.Owner.Value
    protected = [bool]($raw.ControlFlags -band [System.Security.AccessControl.ControlFlags]::DiscretionaryAclProtected)
    present = [bool]($raw.ControlFlags -band [System.Security.AccessControl.ControlFlags]::DiscretionaryAclPresent)
    rules = $rules
  }
}
$item = Get-Item -LiteralPath $root -Force
if (-not $item.PSIsContainer) { throw 'La custodia no es un directorio' }
$rootAcl = Read-SiacDescriptor $item
$files = $null
# Windows PowerShell 5.1 returns the JSON array as one object; @() would nest it.
if ($env:SIAC_EVIDENCE_ACL_FILES) { $files = ConvertFrom-Json -InputObject $env:SIAC_EVIDENCE_ACL_FILES }
$children = @(
  foreach ($child in (Get-ChildItem -LiteralPath $root -Force)) {
    if ($null -ne $files -and $files -notcontains $child.Name) { continue }
    if ($child.PSIsContainer) { throw 'El almacen no admite subdirectorios preexistentes' }
    Read-SiacDescriptor $child
  }
)
@{ sid = $sid; root = $rootAcl; children = $children } | ConvertTo-Json -Compress -Depth 6
`;
const ENCODED = Buffer.from(COMMAND, 'utf16le').toString('base64');

function allowedDescriptor(acl, sid, root) {
  const principals = new Set([sid, SYSTEM, ADMINISTRATORS]);
  const flags = root ? ROOT_FLAGS : FILE_FLAGS;
  return acl?.owner === sid && acl.present === true && (!root || acl.protected === true) &&
    Array.isArray(acl.rules) && acl.rules.length <= 64 &&
    acl.rules.every(rule => rule && principals.has(rule.sid) && rule.type === 0 &&
      Number.isSafeInteger(rule.mask) && rule.mask > 0 && rule.mask <= FULL_CONTROL &&
      (rule.mask & ~FULL_CONTROL) === 0 &&
      Number.isSafeInteger(rule.flags) && rule.flags >= 0 && rule.flags <= flags && (rule.flags & ~flags) === 0) &&
    acl.rules.some(rule => rule.sid === sid && rule.mask === FULL_CONTROL && (!root || rule.flags === ROOT_FLAGS));
}

function aclError() {
  return evidenceError('EVIDENCE_ACL', 'No se pudo verificar una ACL privada de custodia en Windows.');
}

function aclInvocation(root, create, files) {
  // Only a local, canonical drive path. Network shares have separate ACLs.
  if (typeof root !== 'string' || !/^[A-Za-z]:\\/.test(root) || root.includes('\0')) throw aclError();
  if (files !== undefined && (!Array.isArray(files) || !files.length ||
      files.some(file => typeof file !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/i.test(file)))) throw aclError();
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  if (!/^[A-Za-z]:\\/.test(systemRoot)) throw aclError();
  const executable = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^SIAC_EVIDENCE_ACL_(PATH|CREATE|FILES)$/i.test(name)));
  env.SIAC_EVIDENCE_ACL_PATH = root;
  env.SIAC_EVIDENCE_ACL_CREATE = create ? '1' : '0';
  if (files !== undefined) env.SIAC_EVIDENCE_ACL_FILES = JSON.stringify(files);
  return [executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED],
    { env, shell: false, windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }];
}

function verifyOutput(stdout) {
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    throw aclError();
  }
  const sid = result?.sid;
  if (typeof sid !== 'string' || !SID.test(sid) || !allowedDescriptor(result.root, sid, true) ||
      !Array.isArray(result.children) || !result.children.every(acl => allowedDescriptor(acl, sid, false))) {
    throw aclError();
  }
}

async function verifyWindowsEvidenceRoot(root, { create = false, run = promisify(execFile) } = {}) {
  const invocation = aclInvocation(root, create);
  let output;
  try {
    output = await run(...invocation);
  } catch {
    throw aclError();
  }
  verifyOutput(output?.stdout);
}

// SQLite opens synchronously. Include only the files it can access so the
// profile's separate custody subdirectory keeps its own validation policy.
function verifyWindowsProfileRoot(root, { create, files }) {
  const invocation = aclInvocation(root, create, files);
  let stdout;
  try {
    stdout = execFileSync(...invocation);
  } catch {
    throw aclError();
  }
  verifyOutput(stdout);
}

module.exports = { verifyWindowsEvidenceRoot, verifyWindowsProfileRoot };
