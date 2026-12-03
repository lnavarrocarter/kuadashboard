package main

import (
	"net"
	"sort"
)

// What the heartbeat tells KUA about where this host answers (#463): its unicast
// addresses and the databases it runs. KUA links a database call traced to one of
// these addresses to "PostgreSQL :5432 on this VM" instead of only the VM.
// Never names, users, paths or credentials.

const maxHeartbeatAddresses = 16

type heartbeatDatabase struct {
	Engine   string `json:"engine"`
	Port     int    `json:"port"`
	Instance string `json:"instance"`
}

func defaultDatabasePort(engine string) int {
	switch engine {
	case "postgresql":
		return 5432
	case "mysql":
		return 3306
	}
	return 0
}

// localDatabases lists the configured databases that run on this host: a socket, or a
// loopback or empty host. A database the agent reaches on another host is not here.
func localDatabases(databases []databaseConfig) []heartbeatDatabase {
	out := []heartbeatDatabase{}
	for _, d := range databases {
		if d.Host != "" && d.Socket == "" {
			ip := net.ParseIP(d.Host)
			if d.Host != "localhost" && (ip == nil || !ip.IsLoopback()) {
				continue
			}
		}
		port := d.Port
		if port == 0 {
			port = defaultDatabasePort(d.Engine)
		}
		if port <= 0 || port > 65535 || !dbInstanceName.MatchString(d.Name) {
			continue
		}
		out = append(out, heartbeatDatabase{Engine: d.Engine, Port: port, Instance: d.Name})
	}
	return out
}

// usableHostAddress keeps addresses another machine could use to reach this one.
func usableHostAddress(ip net.IP) bool {
	return ip != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() && !ip.IsLinkLocalMulticast() && !ip.IsMulticast() && !ip.IsUnspecified()
}

func hostAddresses(interfaces func() ([]net.Interface, error), addrs func(net.Interface) ([]net.Addr, error)) []string {
	list, err := interfaces()
	if err != nil {
		return []string{}
	}
	seen := map[string]bool{}
	out := []string{}
	for _, iface := range list {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		values, err := addrs(iface)
		if err != nil {
			continue
		}
		for _, value := range values {
			var ip net.IP
			switch v := value.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if !usableHostAddress(ip) || seen[ip.String()] {
				continue
			}
			seen[ip.String()] = true
			out = append(out, ip.String())
		}
	}
	sort.Strings(out)
	if len(out) > maxHeartbeatAddresses {
		out = out[:maxHeartbeatAddresses]
	}
	return out
}

func systemHostAddresses() []string {
	return hostAddresses(net.Interfaces, func(iface net.Interface) ([]net.Addr, error) { return iface.Addrs() })
}
