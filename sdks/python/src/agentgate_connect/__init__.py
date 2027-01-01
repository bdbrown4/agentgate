"""Native AgentGate gateway, Doctor and private MCP connectors."""

from __future__ import annotations

from typing import TYPE_CHECKING

from ._version import __version__ as __version__
from .a2a import A2ARequestError, MemoryTaskStore, StateTaskStore, a2a_reply_modes, a2a_reply_parts
from .approval import ApprovalGate
from .auth import IntrospectionAuthenticator, JwtAuthenticator
from .baseline import BaselineError, capture_baseline, compare_baseline
from .discovery import AGENT_TYPE as A2A_AGENT_CARD_TYPE
from .discovery import CATALOG_TYPE as AI_CATALOG_TYPE
from .discovery import SERVER_TYPE as MCP_SERVER_CARD_TYPE
from .discovery import (
    build_agent_card,
    build_ai_catalog,
    build_mcp_connection_card,
    build_mcp_server_card,
    mcp_server_card_url,
    web_mcp_loader,
    web_mcp_script,
)
from .doctor import Doctor, DoctorReport
from .efficiency import analyze_tool_result, pick_fields, select_response
from .federation import (
    FederationInventory,
    compare_federation_inventories,
    create_federated_gateway,
    plan_federation,
)
from .gateway import (
    MCP_VERSIONS,
    AgentGateway,
    CallContext,
    ConfigurationError,
    InputIssue,
    Principal,
    ToolCallDecision,
)
from .governance import (
    GovernanceCounter,
    build_governance_report,
    compare_governance_reports,
    read_governance_report,
    summarize_governance_report,
)
from .guides import (
    build_public_description,
    render_agents_markdown,
    render_agents_page,
    render_llms_txt,
    render_llms_txt_guide,
)
from .links import (
    agent_discovery_headers,
    agent_head_tags,
    agent_notice,
    agent_robots_txt,
    catalog_link_tag,
    discovery_links,
    escape_html,
    estimate_markdown_tokens,
    markdown_headers,
    markdown_page,
    merge_link_header,
    merge_vary,
    negotiate_markdown,
    parse_link_header,
    prefers_markdown,
)
from .oauth import OAuthServer
from .openapi import ImportedTool, OpenApiOperation, import_openapi_tools
from .operations import (
    OperationConflictError,
    OperationJournal,
    OperationOwnershipError,
    OperationTransitionError,
    hash_arguments,
    migrate_operations,
    stable_stringify,
)
from .plugins import GatewayPlugin, PluginApi, Registry, RegistryConflictError, ToolProvider
from .policy import PolicyDecision, PolicyRule, ToolPolicy
from .rate_limit import RateDecision, RateLimiter
from .registry import (
    REGISTRY_SCHEMA_URL,
    SERVER_CARD_SCHEMA_URL,
    build_registry_manifest,
    is_registry_name,
    validate_registry_manifest,
)
from .schema import validate_json_schema
from .state import MemoryStore, PostgresStore, RedisStore, SQLiteStore, StateStore
from .storefront import (
    CatalogBusiness,
    CatalogPickup,
    CatalogProduct,
    CatalogProperty,
    WebMcpForm,
    catalog_menu_json_ld,
    catalog_product_json_ld,
    content_signal,
    content_signal_headers,
    serialize_json_ld,
)
from .traffic import DOCUMENT_PATHS, AgentCounter, McpAnalytics, public_document_handler
from .ucp import (
    UCP_VERSION,
    UcpCommerce,
    UcpError,
    UcpGateway,
    UcpRequest,
    create_ucp_gateway,
    ucp_catalog_platform,
)

__all__ = [
    "DOCUMENT_PATHS",
    "SERVER_CARD_SCHEMA_URL",
    "ToolCallDecision",
    "mcp_server_card_url",
    "build_mcp_server_card",
    "build_mcp_connection_card",
    "build_ai_catalog",
    "build_agent_card",
    "A2A_AGENT_CARD_TYPE",
    "MCP_SERVER_CARD_TYPE",
    "AI_CATALOG_TYPE",
    "UCP_VERSION",
    "UcpCommerce",
    "UcpError",
    "UcpGateway",
    "UcpRequest",
    "create_ucp_gateway",
    "ucp_catalog_platform",
    "FederationInventory",
    "plan_federation",
    "create_federated_gateway",
    "compare_federation_inventories",
    "GovernanceCounter",
    "build_governance_report",
    "read_governance_report",
    "summarize_governance_report",
    "compare_governance_reports",
    "Registry",
    "RegistryConflictError",
    "GatewayPlugin",
    "PluginApi",
    "ToolProvider",
    "OpenApiOperation",
    "ImportedTool",
    "import_openapi_tools",
    "REGISTRY_SCHEMA_URL",
    "is_registry_name",
    "build_registry_manifest",
    "validate_registry_manifest",
    "build_public_description",
    "render_agents_markdown",
    "render_agents_page",
    "render_llms_txt",
    "render_llms_txt_guide",
    "AgentCounter",
    "McpAnalytics",
    "public_document_handler",
    "merge_vary",
    "parse_link_header",
    "merge_link_header",
    "discovery_links",
    "agent_notice",
    "escape_html",
    "catalog_link_tag",
    "agent_robots_txt",
    "markdown_headers",
    "estimate_markdown_tokens",
    "negotiate_markdown",
    "CatalogBusiness",
    "CatalogPickup",
    "CatalogProperty",
    "CatalogProduct",
    "catalog_product_json_ld",
    "catalog_menu_json_ld",
    "serialize_json_ld",
    "WebMcpForm",
    "content_signal",
    "content_signal_headers",
    "analyze_tool_result",
    "pick_fields",
    "select_response",
    "a2a_reply_modes",
    "a2a_reply_parts",
    "StateTaskStore",
    "OAuthServer",
    "JwtAuthenticator",
    "IntrospectionAuthenticator",
    "RateLimiter",
    "RateDecision",
    "ApprovalGate",
    "ToolPolicy",
    "PolicyRule",
    "PolicyDecision",
    "OperationJournal",
    "OperationConflictError",
    "OperationTransitionError",
    "OperationOwnershipError",
    "migrate_operations",
    "stable_stringify",
    "hash_arguments",
    "StateStore",
    "MemoryStore",
    "SQLiteStore",
    "PostgresStore",
    "RedisStore",
    "AgentGateway",
    "Principal",
    "CallContext",
    "ConfigurationError",
    "InputIssue",
    "MCP_VERSIONS",
    "A2ARequestError",
    "MemoryTaskStore",
    "validate_json_schema",
    "agent_head_tags",
    "agent_discovery_headers",
    "markdown_page",
    "prefers_markdown",
    "web_mcp_script",
    "web_mcp_loader",
    "Connect",
    "Doctor",
    "DoctorReport",
    "BaselineError",
    "capture_baseline",
    "compare_baseline",
]

if TYPE_CHECKING:
    from ._connect import Connect as Connect


def __getattr__(name: str):
    # Standalone Doctor and gateway processes do not use the private MCP server.
    if name == "Connect":
        from ._connect import Connect

        globals()[name] = Connect
        return Connect
    raise AttributeError(name)
