//! Project public product facts and human-reviewed WebMCP field attributes.
use axum::http::{HeaderMap, HeaderValue};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::LazyLock};
use url::Url;

const SCHEMA: &str = "https://schema.org";
const INVALID: &str = "Invalid public catalog fields";
static PRICE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]+(?:\.[0-9]+)?$").unwrap());
static FORM_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_.-]{1,128}$").unwrap());

#[derive(Default, Clone, Debug, Deserialize)]
pub struct CatalogBusiness {
    pub name: String,
    pub url: String,
    pub currency: String,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub id: Option<String>,
    pub description: Option<String>,
    pub logo: Option<String>,
    pub city: Option<String>,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPickup {
    pub method: String,
    pub date: String,
    pub time: String,
    pub time_zone: String,
    pub public_location: Option<String>,
}
#[derive(Clone, Debug, Deserialize)]
pub struct CatalogProperty {
    pub name: String,
    pub value: String,
}
#[derive(Default, Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogProduct {
    pub name: String,
    pub url: String,
    pub sku: String,
    pub price: String,
    pub inventory: u64,
    pub description: Option<String>,
    pub image: Option<String>,
    #[serde(default)]
    pub hide_inventory_level: bool,
    #[serde(default)]
    pub properties: Vec<CatalogProperty>,
    /// None means unrestricted. Some(empty) means no pickup can be promised.
    pub pickups: Option<Vec<CatalogPickup>>,
}

fn label(value: &str) -> Result<&str, &'static str> {
    (!value.trim().is_empty()).then_some(value).ok_or(INVALID)
}
fn url(raw: &str, parent: Option<&Url>) -> Result<Url, &'static str> {
    if raw.contains('\\') || raw.chars().any(char::is_control) {
        return Err(INVALID);
    }
    let raw = label(raw)?;
    let link = if let Some(parent) = parent {
        parent.join(raw)
    } else {
        Url::parse(raw)
    }
    .map_err(|_| INVALID)?;
    if !matches!(link.scheme(), "http" | "https")
        || !link.has_host()
        || link.port() == Some(0)
        || !link.username().is_empty()
        || link.password().is_some()
    {
        return Err(INVALID);
    }
    Ok(link)
}

fn seller(b: &CatalogBusiness) -> Result<(Url, Value), &'static str> {
    if b.currency.len() != 3 || !b.currency.bytes().all(|c| c.is_ascii_uppercase()) {
        return Err(INVALID);
    }
    let root = url(&b.url, None)?;
    let vendor = json!({"@id":url(b.id.as_deref().unwrap_or("#business"),Some(&root))?.as_str(),
        "@type":label(b.kind.as_deref().unwrap_or("LocalBusiness"))?,"name":label(&b.name)?});
    Ok((root, vendor))
}
fn property(k: &str, v: &str) -> Result<Value, &'static str> {
    Ok(json!({"@type":"PropertyValue","name":label(k)?,"value":label(v)?}))
}
fn product(
    b: &CatalogBusiness,
    base: &Url,
    p: &CatalogProduct,
    vendor: Value,
) -> Result<Value, &'static str> {
    if p.inventory > 9_007_199_254_740_991 || !PRICE.is_match(&p.price) {
        return Err(INVALID);
    }
    let link = url(&p.url, Some(base))?;
    let mut offer = json!({"@type":"Offer","url":link.as_str(),"priceCurrency":b.currency,"price":p.price,"seller":vendor});
    if !p.hide_inventory_level {
        offer["inventoryLevel"] = json!({"@type":"QuantitativeValue","value":p.inventory})
    }
    let mut props = p
        .properties
        .iter()
        .map(|field| property(&field.name, &field.value))
        .collect::<Result<Vec<_>, _>>()?;
    if p.inventory == 0 {
        offer["availability"] = json!(format!("{SCHEMA}/OutOfStock"))
    } else if p.pickups.as_ref().is_none_or(|p| !p.is_empty()) {
        offer["availability"] = json!(format!("{SCHEMA}/InStock"));
        if let Some(slots) = &p.pickups {
            offer["availableDeliveryMethod"] = json!(format!("{SCHEMA}/OnSitePickup"));
            for slot in slots {
                let name = format!(
                    "{} pickup ({})",
                    label(&slot.method)?,
                    label(&slot.time_zone)?
                );
                let mut values = vec![label(&slot.date)?, label(&slot.time)?];
                if let Some(city) = slot.public_location.as_deref().filter(|s| !s.is_empty()) {
                    values.push(label(city)?)
                }
                props.push(property(&name, &values.join(" · "))?);
            }
        }
    }
    let mut out = json!({"@id":url("#product",Some(&link))?.as_str(),"url":link.as_str(),"name":label(&p.name)?,"sku":label(&p.sku)?,"offers":offer});
    if let Some(desc) = &p.description {
        out["description"] = json!(label(desc)?)
    }
    if let Some(image) = p.image.as_deref().filter(|s| !s.is_empty()) {
        out["image"] = json!(url(image, Some(&link))?.as_str())
    }
    if !props.is_empty() {
        out["additionalProperty"] = Value::Array(props)
    }
    Ok(out)
}
pub fn catalog_product_json_ld(
    b: &CatalogBusiness,
    item: &CatalogProduct,
) -> Result<Value, &'static str> {
    let (base, vendor) = seller(b)?;
    let mut node = product(b, &base, item, vendor)?;
    node["@type"] = json!("Product");
    node["@context"] = json!(SCHEMA);
    Ok(node)
}
/// Omit the menu if data is unavailable. Pass Some(&[]) for a known empty menu.
pub fn catalog_menu_json_ld(
    b: &CatalogBusiness,
    items: Option<&[CatalogProduct]>,
    menu_name: Option<&str>,
) -> Result<Value, &'static str> {
    let (base, mut node) = seller(b)?;
    node["@context"] = json!(SCHEMA);
    node["url"] = json!(base.as_str());
    node["currenciesAccepted"] = json!(&b.currency);
    if let Some(desc) = b.description.as_deref().filter(|s| !s.is_empty()) {
        node["description"] = json!(label(desc)?)
    }
    if let Some(logo) = b.logo.as_deref().filter(|s| !s.is_empty()) {
        node["logo"] = json!(url(logo, Some(&base))?.as_str())
    }
    if let Some(city) = b.city.as_deref().filter(|s| !s.is_empty()) {
        node["areaServed"] = json!({"@type":"City","name":label(city)?})
    }
    if let Some(items) = items {
        let mut rows = Vec::new();
        for item in items {
            let mut row = product(b, &base, item, json!({"@id":node["@id"]}))?;
            row["@type"] = json!(["MenuItem", "Product"]);
            rows.push(row);
        }
        node["hasMenu"] = json!({"@type":"Menu","@id":url("#menu",Some(&base))?.as_str(),
            "name":label(menu_name.unwrap_or("Menu"))?,"hasMenuItem":rows});
    }
    Ok(node)
}
pub fn serialize_json_ld(value: &Value) -> String {
    value.to_string().replace('<', "\\u003c")
}

/// Plain attribute maps, to be encoded by the host's template engine.
pub struct WebMcpForm {
    pub form: BTreeMap<String, String>,
    active: bool,
}
impl WebMcpForm {
    pub fn new(name: &str, description: &str, enabled: bool, reserved: &[String]) -> Self {
        let active = enabled
            && FORM_NAME.is_match(name)
            && !description.trim().is_empty()
            && !reserved.iter().any(|n| n == name);
        let mut form = BTreeMap::new();
        if active {
            form.insert("toolname".into(), name.into());
            form.insert("tooldescription".into(), description.into());
        }
        Self { form, active }
    }
    pub fn field(
        &self,
        name: &str,
        description: &str,
        title: Option<&str>,
    ) -> BTreeMap<String, String> {
        let mut out = BTreeMap::from([("name".into(), name.into())]);
        if self.active && !name.trim().is_empty() && !description.trim().is_empty() {
            out.insert("toolparamdescription".into(), description.into());
            if let Some(v) = title.filter(|v| !v.trim().is_empty()) {
                out.insert("toolparamtitle".into(), v.into());
            }
        }
        out
    }
}
pub fn content_signal(signals: &BTreeMap<String, String>) -> Result<String, &'static str> {
    let mut parts = vec![];
    for key in ["search", "ai-input", "ai-train"] {
        if let Some(v) = signals.get(key) {
            if !matches!(v.as_str(), "yes" | "no") {
                return Err("Expected yes or no");
            }
            parts.push(format!("{key}={v}"));
        }
    }
    Ok(parts.join(", "))
}
pub fn content_signal_headers(
    signals: &BTreeMap<String, String>,
    existing: &HeaderMap,
) -> Result<HeaderMap, &'static str> {
    let mut headers = existing.clone();
    if !headers.contains_key("content-signal") {
        let signal = content_signal(signals)?;
        if !signal.is_empty() {
            headers.insert(
                "content-signal",
                HeaderValue::from_str(&signal).map_err(|_| "Invalid signal")?,
            );
        }
    }
    Ok(headers)
}
