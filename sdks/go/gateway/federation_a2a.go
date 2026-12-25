package gateway

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/bdbrown4/agentgate/sdks/go/state"
)

const (
	fedSelect  = "agentgate.skill"
	fedTask    = "agf-task-"
	fedContext = "agf-context-"
)

func fedMissing() error { return &RequestError{-32001, "Task or context not found."} }
func fedFailed() error {
	return &RequestError{-32603, "The remote agent could not complete this request."}
}
func (s *fedSource) importSkills(ctx context.Context) ([]Object, error) {
	card, _, err := s.exchange(ctx, "card", nil, map[string]string{"a2a-version": s.version})
	if err != nil {
		return nil, err
	}
	var skills []Object
	for _, key := range s.skills {
		var skill Object
		for _, item := range list(card["skills"]) {
			if obj(item)["id"] == key {
				if skill != nil {
					return nil, invalidFederation
				}
				skill = obj(item)
			}
		}
		name, a := skill["name"].(string)
		description, b := skill["description"].(string)
		if !a || !b {
			return nil, invalidFederation
		}
		id := s.Namespace + "__" + key
		name = cleanMetadata(name, 256)
		if name == "" {
			name = id
		}
		tags := []string{}
		for j, tag := range list(skill["tags"]) {
			if j >= 32 {
				break
			}
			if v := cleanMetadata(str(tag), 128); v != "" {
				tags = append(tags, v)
			}
		}
		skills = append(skills, Object{"id": id, "name": name, "description": `Set message.metadata["agentgate.skill"] to ` + fedEncoded(id) + ". " + cleanMetadata(description, 2048), "tags": tags})
	}
	protocol := card["protocolVersion"]
	for _, v := range list(card["supportedInterfaces"]) {
		o := obj(v)
		if o["protocolBinding"] == "JSONRPC" && o["url"] == s.URL && o["protocolVersion"] == s.version {
			protocol = s.version
			break
		}
	}
	s.versionSeen(protocol, card["version"], false)
	s.contract(skills)
	return skills, nil
}

type delegatedAgents struct {
	local  AgentOptions
	routes map[string]*fedSource
	store  state.Store
}

func mountFederatedAgents(o *AgentOptions, routes map[string]*fedSource, store state.Store) {
	if store == nil {
		store = state.NewMemoryStore()
	}
	d := &delegatedAgents{*o, routes, store}
	o.OnMessage = d.message
	o.OnGetTask = d.task(false)
	o.OnCancelTask = d.task(true)
}

func fedBindingKey(c *Call, id string) string {
	return "federation:a2a:" + c.Gateway.Absolute("/a2a") + ":" + id
}
func fedOwner(p Principal) any {
	if p.Anonymous {
		return nil
	}
	return p.ID
}
func (d *delegatedAgents) resolve(c *Call, id string) (Object, error) {
	raw, err := d.store.Get(c, fedBindingKey(c, id))
	if err != nil {
		return nil, fedFailed()
	}
	v := obj(raw)
	s := d.routes[str(v["selector"])]
	if s == nil {
		return nil, fedMissing()
	}
	// Older bindings may contain the operator's original URL, for example
	// a bare origin without the normalized trailing slash.
	endpoint, _, err := fedURL(str(v["endpoint"]), s.AllowLoopback)
	if err != nil || endpoint != s.URL || !has(v, "owner") || v["owner"] != fedOwner(c.Principal) ||
		!tenantMatches(v, c.Principal) || !c.Principal.Has(s.scopes...) || !c.Principal.Has(d.local.Scopes...) {
		return nil, fedMissing()
	}
	return v, nil
}

func (d *delegatedAgents) task(cancel bool) Handler {
	return func(c *Call, p Object) (Object, error) {
		id := str(p["id"])
		if !strings.HasPrefix(id, fedTask) {
			local := d.local.OnGetTask
			if cancel {
				local = d.local.OnCancelTask
			}
			if local != nil {
				return local(c, p)
			}
			return nil, nil
		}
		v, err := d.resolve(c, id)
		if err != nil {
			return nil, err
		}
		if str(v["taskId"]) == "" {
			return nil, fedMissing()
		}
		return d.delegate(c, str(v["selector"]), v, id, nil, cancel)
	}
}
func (d *delegatedAgents) message(c *Call, m Object) (Object, error) {
	meta := clone(obj(m["metadata"]))
	tid, cid := str(m["taskId"]), str(m["contextId"])
	task, prior := strings.HasPrefix(tid, fedTask), strings.HasPrefix(cid, fedContext)
	if !has(meta, fedSelect) && !task && !prior {
		if d.local.OnMessage != nil {
			return d.local.OnMessage(c, m)
		}
		return nil, &RequestError{-32004, "Select a federated agent skill."}
	}
	var v Object
	if task || prior {
		id := cid
		if task {
			id = tid
		}
		var err error
		v, err = d.resolve(c, id)
		if err != nil {
			return nil, err
		}
	}
	selector := str(v["selector"])
	if has(meta, fedSelect) {
		selector = str(meta[fedSelect])
	}
	s := d.routes[selector]
	mid, known := m["messageId"].(string)
	if s == nil || v != nil && v["selector"] != selector || m["taskId"] != nil && !task ||
		m["contextId"] != nil && (!prior || cid != v["localContext"]) || m["messageId"] != nil && !known ||
		len(list(m["parts"])) == 0 || m["role"] != "user" {
		return nil, &RequestError{-32602, "Invalid federated agent selection or message."}
	}
	if !c.Principal.Has(s.scopes...) {
		return nil, &RequestError{-32600, "Insufficient scope for this skill."}
	}
	if !known {
		mid = randomID()
	}
	out := Object{"kind": "message", "role": "user", "messageId": mid, "parts": m["parts"]}
	delete(meta, fedSelect)
	delete(meta, "owner")
	if len(meta) > 0 {
		out["metadata"] = meta
	}
	put(out, "taskId", str(v["taskId"]))
	put(out, "contextId", str(v["contextId"]))
	return d.delegate(c, selector, v, tid, out, false)
}

func fedReply(v Object, modern bool, tid, cid string) (Object, error) {
	if modern {
		v = fromModern(v)
	}
	mid, ok := v["messageId"].(string)
	if v["role"] != "agent" && v["role"] != "user" || len(list(v["parts"])) == 0 || !ok && v["messageId"] != nil {
		return nil, fedFailed()
	}
	for _, part := range list(v["parts"]) {
		if _, ok := obj(part)["kind"].(string); !ok {
			return nil, fedFailed()
		}
	}
	if !ok {
		mid = randomID()
	}
	out := Object{"kind": "message", "messageId": mid, "role": v["role"], "parts": v["parts"]}
	put(out, "taskId", tid)
	put(out, "contextId", cid)
	return out, nil
}
func fedTaskReply(v Object, modern bool, tid, cid string) (Object, error) {
	status := obj(v["status"])
	current := str(status["state"])
	if modern {
		current = strings.ReplaceAll(strings.ToLower(strings.TrimPrefix(current, "TASK_STATE_")), "_", "-")
	}
	if !slices.Contains([]string{"submitted", "working", "completed", "failed", "canceled", "input-required", "rejected", "auth-required", "unknown"}, current) {
		return nil, fedFailed()
	}
	summary := Object{"state": current}
	put(summary, "timestamp", str(status["timestamp"]))
	if status["message"] != nil {
		reply, err := fedReply(obj(status["message"]), modern, tid, cid)
		if err != nil {
			return nil, err
		}
		summary["message"] = reply
	}
	out := Object{"kind": "task", "status": summary, "id": tid}
	put(out, "contextId", cid)
	if v["history"] != nil {
		history, ok := v["history"].([]any)
		if !ok {
			return nil, fedFailed()
		}
		for i, msg := range history {
			r, err := fedReply(obj(msg), modern, tid, cid)
			if err != nil {
				return nil, err
			}
			history[i] = r
		}
		out["history"] = history
	}
	if v["artifacts"] != nil {
		artifacts, ok := v["artifacts"].([]any)
		if !ok {
			return nil, fedFailed()
		}
		for i, item := range artifacts {
			a := obj(item)
			if modern {
				a = fromModern(a)
			}
			if list(a["parts"]) == nil {
				return nil, fedFailed()
			}
			clean := Object{}
			for _, key := range []string{"artifactId", "name", "description", "parts"} {
				if a[key] != nil {
					clean[key] = a[key]
				}
			}
			artifacts[i] = clean
		}
		out["artifacts"] = artifacts
	}
	return out, nil
}

func (d *delegatedAgents) delegate(c *Call, selector string, b Object, tid string, msg Object, cancel bool) (Object, error) {
	s := d.routes[selector]
	modern := s.version == "1.0"
	method := "tasks/get"
	params := Object{"id": b["taskId"]}
	if msg != nil {
		method = "message/send"
		if modern {
			msg = toModern(msg)
		}
		params = Object{"message": msg}
		if c.AcceptedOutputModes != nil {
			params["configuration"] = Object{"acceptedOutputModes": c.AcceptedOutputModes}
		}
	} else if cancel {
		method = "tasks/cancel"
	}
	if modern {
		method = map[string]string{"message/send": "SendMessage", "tasks/get": "GetTask", "tasks/cancel": "CancelTask"}[method]
	}
	r, _, err := s.exchange(c, method, params, map[string]string{"a2a-version": s.version})
	if err != nil {
		return nil, fedFailed()
	}
	isMsg := msg != nil && r["kind"] == "message"
	if modern && msg != nil {
		isMsg = r["message"] != nil
		if isMsg == (r["task"] != nil) {
			return nil, fedFailed()
		}
		if isMsg {
			r = obj(r["message"])
		} else {
			r = obj(r["task"])
		}
	}
	remote, ok := r["contextId"].(string)
	if !ok && r["contextId"] != nil || str(b["contextId"]) != "" && remote != "" && remote != b["contextId"] {
		return nil, fedFailed()
	}
	if remote == "" {
		remote = str(b["contextId"])
	}
	cid := str(b["localContext"])
	if cid == "" && remote != "" {
		cid = fedContext + randomID()
	}
	base := Object{"selector": selector, "endpoint": s.URL, "owner": fedOwner(c.Principal)}
	put(base, "tenant", c.Principal.Tenant)
	put(base, "contextId", remote)
	put(base, "localContext", cid)
	remoteTask := str(b["taskId"])
	var result Object
	if isMsg {
		if str(r["taskId"]) != "" && str(r["taskId"]) != remoteTask {
			return nil, fedFailed()
		}
		result, err = fedReply(r, modern, tid, cid)
		if err != nil || result["role"] != "agent" {
			return nil, fedFailed()
		}
	} else {
		if !modern && r["kind"] != "task" || str(r["id"]) == "" || remoteTask != "" && remoteTask != r["id"] {
			return nil, fedFailed()
		}
		remoteTask = str(r["id"])
		if tid == "" {
			tid = fedTask + randomID()
		}
		result, err = fedTaskReply(r, modern, tid, cid)
		if err != nil {
			return nil, err
		}
		// Only the verified local identity may own a delegated task. A
		// second worker may have its binding but no in-memory snapshot.
		meta := Object{}
		if !c.Principal.Anonymous {
			meta["owner"] = c.Principal.ID
		}
		put(meta, "tenant", c.Principal.Tenant)
		if len(meta) != 0 {
			result["metadata"] = meta
		}
	}
	if cid != "" && d.store.Set(c, fedBindingKey(c, cid), clone(base), 24*time.Hour) != nil {
		return nil, fedFailed()
	}
	if tid != "" && remoteTask != "" {
		base["taskId"] = remoteTask
		if d.store.Set(c, fedBindingKey(c, tid), base, 24*time.Hour) != nil {
			return nil, fedFailed()
		}
	}
	return result, nil
}
