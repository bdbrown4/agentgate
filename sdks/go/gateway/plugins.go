package gateway

import (
	"errors"
	"fmt"
	"slices"
	"sync"
)

// RegistryConflictError identifies both owners. No registered tool is replaced.
type RegistryConflictError struct{ Key, ExistingOwner, NewOwner string }

func (e *RegistryConflictError) Error() string {
	return fmt.Sprintf("%q already belongs to %q, cannot register for %q", e.Key, e.ExistingOwner, e.NewOwner)
}

// Registry preserves registration order and never holds its mutex while a
// validator, plugin or user handler runs. Configure hooks before first use.
type Registry[T any] struct {
	mu             sync.RWMutex
	entries        map[string]T
	owners         map[string]string
	order          []string
	revision       uint64
	key            func(T) string
	validate       func(T) error
	OnRegistered   func(T, string)
	OnUnregistered func(string, T)
}

func NewRegistry[T any](key func(T) string, validate func(T) error) *Registry[T] {
	return &Registry[T]{entries: map[string]T{}, owners: map[string]string{}, key: key, validate: validate}
}
func (r *Registry[T]) Register(item T, owner string) error {
	if r.validate != nil {
		if err := r.validate(item); err != nil {
			return err
		}
	}
	key := r.key(item)
	if key == "" || owner == "" {
		return errors.New("entry needs a key and an owner")
	}
	r.mu.Lock()
	if previous, exists := r.owners[key]; exists {
		r.mu.Unlock()
		return &RegistryConflictError{key, previous, owner}
	}
	r.entries[key], r.owners[key] = item, owner
	r.order = append(r.order, key)
	r.revision++
	r.mu.Unlock()
	if r.OnRegistered != nil {
		r.OnRegistered(item, owner)
	}
	return nil
}
func (r *Registry[T]) Unregister(key string) bool {
	r.mu.Lock()
	v, ok := r.entries[key]
	if ok {
		delete(r.owners, key)
		delete(r.entries, key)
		i := slices.Index(r.order, key)
		r.order = slices.Delete(r.order, i, i+1)
		r.revision++
	}
	r.mu.Unlock()
	if ok && r.OnUnregistered != nil {
		r.OnUnregistered(key, v)
	}
	return ok
}
func (r *Registry[T]) Revision() uint64 { r.mu.RLock(); defer r.mu.RUnlock(); return r.revision }
func (r *Registry[T]) Size() int        { r.mu.RLock(); defer r.mu.RUnlock(); return len(r.entries) }
func (r *Registry[T]) OwnerOf(key string) string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.owners[key]
}
func (r *Registry[T]) Get(key string) (T, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	v, ok := r.entries[key]
	return v, ok
}
func (r *Registry[T]) Has(key string) bool { _, ok := r.Get(key); return ok }
func (r *Registry[T]) List() []T {
	r.mu.RLock()
	defer r.mu.RUnlock()
	rows := make([]T, len(r.order))
	for i, key := range r.order {
		rows[i] = r.entries[key]
	}
	return rows
}
func newEntries() *Registry[*entry] { return NewRegistry(func(e *entry) string { return e.key }, nil) }
func (g *Gateway) registry(kind string) *Registry[*entry] {
	if kind == "skills" {
		return g.skills
	}
	return g.entries[kind]
}

// ToolProvider is a read-only host view, including private entries. It returns
// detached descriptor copies. Use Visible for public, caller-filtered lists.
type ToolProvider struct{ source *Registry[*entry] }

func (g *Gateway) Provider(kind string) ToolProvider { return ToolProvider{g.registry(kind)} }
func (p ToolProvider) Revision() uint64 {
	if p.source == nil {
		return 0
	}
	return p.source.Revision()
}
func (p ToolProvider) Size() int {
	if p.source == nil {
		return 0
	}
	return p.source.Size()
}
func (p ToolProvider) Has(key string) bool { return p.source != nil && p.source.Has(key) }
func (p ToolProvider) OwnerOf(key string) string {
	if p.source == nil {
		return ""
	}
	return p.source.OwnerOf(key)
}
func hostEntry(e *entry) Object {
	v := clone(e.info)
	if len(e.scopes) > 0 {
		v["scopes"] = slices.Clone(e.scopes)
	}
	return v
}
func (p ToolProvider) Get(key string) Object {
	if p.source != nil {
		if v, ok := p.source.Get(key); ok {
			return hostEntry(v)
		}
	}
	return nil
}
func (p ToolProvider) List() []Object {
	out := []Object{}
	if p.source != nil {
		for _, v := range p.source.List() {
			out = append(out, hostEntry(v))
		}
	}
	return out
}
func (g *Gateway) Unregister(kind, key string) bool {
	r := g.registry(kind)
	return r != nil && r.Unregister(key)
}

type PluginAPI struct {
	Gateway         *Gateway
	Name, Namespace string
}

// UseNamed applies namespacing and preserves the original resource URI.
func (g *Gateway) UseNamed(name, namespace string, setup func(PluginAPI) error) error {
	if name == "" || setup == nil {
		return errors.New("plugin requires a name and setup")
	}
	return setup(PluginAPI{g, name, namespace})
}
func (a PluginAPI) label(key string) string {
	if a.Namespace == "" || key == "" {
		return key
	}
	return a.Namespace + "__" + key
}
func (a PluginAPI) Tool(t Tool) error         { t.Name = a.label(t.Name); return a.Gateway.addTool(t, a.Name) }
func (a PluginAPI) Resource(r Resource) error { return a.Gateway.addResource(r, a.Name) }
func (a PluginAPI) Prompt(p Prompt) error {
	p.Name = a.label(p.Name)
	return a.Gateway.addPrompt(p, a.Name)
}
func (a PluginAPI) Skill(s Object) error {
	item := clone(s)
	if item == nil {
		return errors.New("invalid skill")
	}
	key := a.label(str(item["id"]))
	item["id"] = key
	return a.Gateway.skills.Register(&entry{info: item, key: key}, a.Name)
}
func (g *Gateway) Skill(s Object) error { return (PluginAPI{Gateway: g, Name: "gateway"}).Skill(s) }
