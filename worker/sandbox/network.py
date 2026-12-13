"""Dedicated VM firewall: agent egress cannot reach private networks or VM services."""
import ipaddress
import os
import subprocess
import sys
from pathlib import Path

# Lima's user-mode network provides DNS at this address, and the Mac's model
# bridge behind it.
LIMA_HOST = '192.168.5.2'
# Elsewhere the sandbox manager reaches this host over SSH and listens on the
# sandbox network's own gateway (a reverse tunnel, see control_api.py)...
GATEWAY = '172.30.60.1'
# What sandboxes read as /etc/resolv.conf: the host's own forwarder (dns_forwarder.py) on
# their gateway, which writes down each lookup and sends it on to UPSTREAM.
RESOLV = Path('/etc/raytace/resolv.conf')
UPSTREAM = Path('/etc/raytace/upstream-dns')
# Where a sandbox may not connect: private, link-local and multicast ranges,
# and with them the VM's services and the cloud metadata server. engine.py
# reads this list to call a connection there refused, whatever the call returned.
REJECTED = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
            '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4']
# The manager's bridge as sandboxes address it; projects.py puts it in their env.
BRIDGE = Path('/etc/raytace/bridge')
# A host layer may put a front before the bridge on the gateway (a port that
# forwards to it): it writes the front's port here, and sandboxes then address
# the front, while the bridge itself is kept in BRIDGE_UPSTREAM. engine.py
# counts both as RayTrace's own. The direct way stays open, for sandboxes
# made before the front.
BRIDGE_FRONT = Path('/etc/raytace/bridge-front')
BRIDGE_UPSTREAM = Path('/etc/raytace/bridge-upstream')


def run(*args):
    subprocess.run(args, check=True)


def _lima_nameserver():
    try:
        for line in VM_RESOLV.read_text().splitlines():
            words = line.split()
            if len(words) > 1 and words[0] == 'nameserver' and words[1] in (LIMA_HOST, '192.168.5.3'):
                return words[1]
    except OSError:
        pass
    return None


def is_local_lima():
    """Return True when running inside a local Lima VM (independent of DNS choice)."""
    return _lima_nameserver() is not None


def resolver():
    """The resolver the host's forwarder sends sandboxes' lookups on to."""
    # RAYTACE_DNS is set once at setup (sudo drops it on later runs from
    # run.py), so the address already written wins after that. A cloud VM
    # sets a public resolver: its own DNS server is the metadata server
    # (169.254.169.254 on GCP), which the rules below must keep blocked.
    if os.environ.get('RAYTACE_DNS'):
        return os.environ['RAYTACE_DNS']
    try:
        words = UPSTREAM.read_text().split()
    except OSError:
        words = []
    if words:
        return words[0]
    if UPSTREAM.exists():
        # A truncated write (or hand edit) leaves a file that parses to
        # nothing; fall through instead of raising IndexError and let the
        # fresh value below overwrite it on this run.
        print(f'RayTrace: ignoring unparseable {UPSTREAM}', file=sys.stderr)
    try:
        names = RESOLV.read_text().split()
    except OSError:
        names = []
    # A host set up before the forwarder: its sandboxes asked the resolver themselves.
    if len(names) > 1 and names[1] != GATEWAY:
        return names[1]
    return LIMA_HOST


# The resolver this VM itself is set up with (systemd-resolved's upstream list).
VM_RESOLV = Path('/run/systemd/resolve/resolv.conf')


def forward_to():
    """Where the host's forwarder sends lookups on to: resolver(), except on a
    local Lima VM. There resolver() stays LIMA_HOST (it also says sandboxes
    reach the bridge at LIMA_HOST), but LIMA_HOST answers DNS only under vz,
    on macOS. Under QEMU (Lima on Linux, so also inside WSL2) the user-mode
    network's DNS is 192.168.5.3 and nothing answers at LIMA_HOST:53, so the
    resolver never came up. Ask what the VM itself asks, within Lima's network."""
    dns = resolver()
    if dns != LIMA_HOST:
        return dns
    return _lima_nameserver() or LIMA_HOST


def _normalize_bridge(raw):
    value = raw.strip().removeprefix('http://').rstrip('/')
    if ':' not in value:
        raise ValueError(f'Invalid bridge address: {raw!r}')
    address, port_str = value.rsplit(':', 1)
    ipaddress.IPv4Address(address)
    if not port_str.isdigit():
        raise ValueError(f'Invalid bridge port: {raw!r}')
    port = int(port_str)
    if not (0 < port < 65536 and port != 53):
        raise ValueError(f'Invalid bridge port: {raw!r}')
    return f'{address}:{port}'


def private_bridge():
    """...or, hosted, the control plane's bridge at its private address:port
    (RAYTACE_BRIDGE, set once at setup like RAYTACE_DNS, then kept in BRIDGE)."""
    env_bridge = os.environ.get('RAYTACE_BRIDGE', '').strip()
    if env_bridge:
        return _normalize_bridge(env_bridge)
    for source in (BRIDGE_UPSTREAM, BRIDGE):
        try:
            raw = source.read_text().strip()
        except OSError:
            continue
        if not raw:
            continue
        try:
            written = _normalize_bridge(raw)
        except ValueError:
            print(f'RayTrace: ignoring unparseable {source}', file=sys.stderr)
            continue
        return written if not written.startswith((LIMA_HOST + ':', GATEWAY + ':')) else None
    return None


def front_port():
    """The port of the front before the bridge, or None without one."""
    try:
        port = int(BRIDGE_FRONT.read_text().strip())
    except (OSError, ValueError):
        return None
    return port if 0 < port < 65536 and port != 53 else None


def _write_atomic(path, text, mode=None):
    staged = path.with_name(f'{path.name}.{os.getpid()}.new')
    try:
        staged.write_text(text)
        if mode is not None:
            os.chmod(staged, mode)
        staged.replace(path)
    except BaseException:
        staged.unlink(missing_ok=True)
        raise


def write_bridge(direct):
    """Writes where sandboxes reach the bridge; the front's port when they reach it through one."""
    port = front_port()
    if port:
        _write_atomic(BRIDGE_UPSTREAM, direct + '\n')
        _write_atomic(BRIDGE, f'http://{GATEWAY}:{port}\n')
        return port
    _write_atomic(BRIDGE, f'http://{direct}\n')
    BRIDGE_UPSTREAM.unlink(missing_ok=True)
    return None


if __name__ == '__main__':
    dns = resolver()
    _write_atomic(UPSTREAM, dns + '\n')
    RESOLV.write_text(f'nameserver {GATEWAY}\n')
    if subprocess.run(['docker', 'network', 'inspect', 'raytace-egress'], stdout=subprocess.DEVNULL,
                      stderr=subprocess.DEVNULL).returncode:
        run('docker', 'network', 'create', '--driver=bridge', '--subnet=172.30.60.0/24',
            '--opt=com.docker.network.bridge.name=br-raytace', 'raytace-egress')
    def rule(chain, *args):
        if subprocess.run(['iptables', '-C', chain, *args], stderr=subprocess.DEVNULL).returncode:
            run('iptables', '-I', chain, '1', *args)
    for destination in REJECTED:
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', destination, '-j', 'REJECT')
    rule('INPUT', '-i', 'br-raytace', '-j', 'REJECT')
    # Only DNS is exempted, and only at the host's forwarder on the gateway.
    # The rule that let sandboxes ask the resolver itself is taken away: a
    # lookup that went round the forwarder would be one nobody wrote down.
    for protocol in ['udp', 'tcp']:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY, '-p', protocol, '--dport', '53', '-j', 'ACCEPT')
        former = ['DOCKER-USER', '-i', 'br-raytace', '-d', dns, '-p', protocol, '--dport', '53', '-j', 'ACCEPT']
        if not subprocess.run(['iptables', '-C', *former], stderr=subprocess.DEVNULL).returncode:
            run('iptables', '-D', *former)
    # Only the authenticated model and transcript bridge. Its management API rejects this Host.
    bridge = private_bridge()
    if bridge:
        # Above the private-range rejects: this one address and port, nothing else on the VPC.
        address, port = bridge.rsplit(':', 1)
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', address, '-p', 'tcp', '--dport', port, '-j', 'ACCEPT')
        direct = bridge
    elif is_local_lima():
        rule('DOCKER-USER', '-i', 'br-raytace', '-d', LIMA_HOST,
             '-p', 'tcp', '--dport', '8799', '-j', 'ACCEPT')
        direct = f'{LIMA_HOST}:8799'
    else:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY,
             '-p', 'tcp', '--dport', '8799', '-j', 'ACCEPT')
        direct = f'{GATEWAY}:8799'
    front = write_bridge(direct)
    if front:
        rule('INPUT', '-i', 'br-raytace', '-d', GATEWAY, '-p', 'tcp', '--dport', str(front), '-j', 'ACCEPT')
