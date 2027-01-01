using System.Text.Json.Nodes;

namespace AgentGate.Connect;

/// <summary>The first owner retains its entry when another plugin attempts to replace it.</summary>
public sealed class RegistryConflictException(string key, string existingOwner, string newOwner)
    : ArgumentException($"'{key}' belongs to '{existingOwner}'. Cannot register for '{newOwner}'.")
{
    /// <summary>Conflicting name, skill ID or resource URI.</summary>
    public string Key { get; } = key;
    /// <summary>Owner of the registered entry.</summary>
    public string ExistingOwner { get; } = existingOwner;
    /// <summary>Owner of the rejected entry.</summary>
    public string NewOwner { get; } = newOwner;
}

/// <summary>Ordered local registry. Validators and hooks run outside the registry lock.</summary>
public sealed class Registry<T>(Func<T, string> keyOf, Action<T>? validate = null,
    Action<T, string>? onRegistered = null, Action<string, T>? onUnregistered = null) where T : class
{
    private readonly OrderedDictionary<string, (string Owner, T Value)> items = new(StringComparer.Ordinal);
    private readonly object sync = new();
    private long revision;
    /// <summary>Changes only on successful registration and removal.</summary>
    public long Revision { get { lock (sync) return revision; } }
    /// <summary>Current number of registered entries.</summary>
    public int Count { get { lock (sync) return items.Count; } }
    /// <summary>Look up an owner.</summary>
    public string? OwnerOf(string key) { lock (sync) return items.TryGetValue(key, out var v) ? v.Owner : null; }
    /// <summary>Check for a registered key.</summary>
    public bool Has(string key) { lock (sync) return items.ContainsKey(key); }
    /// <summary>Look up a live entry.</summary>
    public T? Get(string key) { lock (sync) return items.TryGetValue(key, out var v) ? v.Value : null; }
    /// <summary>Snapshot the current set in registration order.</summary>
    public T[] List() { lock (sync) return items.Values.Select(x => x.Value).ToArray(); }
    internal (string Key, string Owner, T Entry)[] Registrations()
    {
        lock (sync) return items.Select(x => (x.Key, x.Value.Owner, x.Value.Value)).ToArray();
    }
    /// <summary>Validate and add an entry under a host-specified owner.</summary>
    public T Register(T value, string owner = "gateway")
    {
        validate?.Invoke(value);
        string key = keyOf(value);
        if (string.IsNullOrWhiteSpace(key) || string.IsNullOrWhiteSpace(owner)) throw new ArgumentException("An entry needs a key and an owner.");
        lock (sync)
        {
            if (items.TryGetValue(key, out var v)) throw new RegistryConflictException(key, v.Owner, owner);
            items.Add(key, (owner, value));
            revision++;
        }
        onRegistered?.Invoke(value, owner);
        return value;
    }
    /// <summary>Remove a key. An in-flight call retains its original handler and policy.</summary>
    public bool Unregister(string key)
    {
        T old;
        lock (sync)
        {
            if (!items.TryGetValue(key, out var row)) return false;
            old = row.Value;
            items.Remove(key);
            revision++;
        }
        onUnregistered?.Invoke(key, old);
        return true;
    }
}

public sealed partial class AgentGateway
{
    private readonly Registry<JsonObject> skills = new(s => Str(s["id"]) ?? "");

    /// <summary>Host-only access to detached metadata, including private entries.</summary>
    public sealed class ToolProvider
    {
        private readonly AgentGateway gateway;
        private readonly string kind;
        private Registry<Entry> Source => gateway.entries[kind];
        internal ToolProvider(AgentGateway gateway, string kind) => (this.gateway, this.kind) = (gateway, kind);
        private static JsonObject HostCopy(Entry e)
        {
            var doc = Copy(e.Info);
            if (e.Scopes.Length > 0) doc["scopes"] = Strings(e.Scopes);
            return doc;
        }
        /// <summary>Revision of this surface.</summary>
        public long Revision => kind == "skills" ? gateway.skills.Revision : Source.Revision;
        /// <summary>Owner name, or null for an unknown entry.</summary>
        public string? OwnerOf(string key) => kind == "skills" ? gateway.skills.OwnerOf(key) : Source.OwnerOf(key);
        /// <summary>Check for a registered entry.</summary>
        public bool Has(string key) => OwnerOf(key) != null;
        /// <summary>Return a detached metadata snapshot.</summary>
        public JsonObject? Get(string key) => kind == "skills" ? gateway.skills.Get(key)?.DeepClone().AsObject()
            : Source.Get(key) is Entry value ? HostCopy(value) : null;
        /// <summary>List detached metadata in registration order.</summary>
        public JsonObject[] List() => kind == "skills" ? gateway.skills.List().Select(Copy).ToArray() : Source.List().Select(HostCopy).ToArray();
    }

    /// <summary>Get the tools, resources, prompts or skills registry for host inspection.</summary>
    public ToolProvider Provider(string kind = "tools") => new(this, kind);
    /// <summary>Remove an existing registration before changing its access policy.</summary>
    public bool Unregister(string kind, string key) => kind == "skills" ? skills.Unregister(key) : entries[kind].Unregister(key);
    /// <summary>Register a public A2A skill.</summary>
    public AgentGateway Skill(JsonObject value)
    {
        skills.Register(Copy(value));
        return this;
    }

    /// <summary>Mount a trusted named plugin. Resources keep their declared URI.</summary>
    public AgentGateway Use(string name, Action<PluginApi> setup, string? prefix = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        setup(new PluginApi(this, name, prefix));
        return this;
    }

    /// <summary>All methods apply the same policy validation as direct registration.</summary>
    public sealed class PluginApi
    {
        /// <summary>Owning application gateway.</summary>
        public AgentGateway Gateway { get; }
        /// <summary>Owner of all entries added by this plugin.</summary>
        public string Name { get; }
        /// <summary>Optional namespace, before the double underscore.</summary>
        public string? Namespace { get; }
        internal PluginApi(AgentGateway gateway, string name, string? prefix) => (Gateway, Name, Namespace) = (gateway, name, prefix);
        private string Key(string name) => string.IsNullOrEmpty(Namespace) || name == "" ? name : Namespace + "__" + name;
        /// <summary>Register a tool with the plugin prefix.</summary>
        public void Tool(GatewayTool tool) => Gateway.AddTool(tool with { Name = Key(tool.Name) }, Name);
        /// <summary>Register a resource at its original URI.</summary>
        public void Resource(string uri, string name, GatewayHandler read, string? mimeType = null, string[]? scopes = null, string? description = null)
            => Gateway.AddResource(uri, name, read, mimeType, scopes, description, Name);
        /// <summary>Register a prompt with the plugin prefix.</summary>
        public void Prompt(string name, GatewayHandler get, string? description = null, JsonArray? arguments = null, string[]? scopes = null)
            => Gateway.AddPrompt(Key(name), get, description, arguments, scopes, Name);
        /// <summary>Prefix the skill ID and preserve the display name.</summary>
        public void Skill(JsonObject skill)
        {
            var copy = Copy(skill);
            copy["id"] = Key(Str(copy["id"]) ?? "");
            Gateway.skills.Register(copy, Name);
        }
    }
}
