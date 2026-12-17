/** Public facts selected by the host. Never pass a customer or order record. */
export interface CatalogBusiness {
  name: string;
  url: string;
  /** Three-letter currency code shared by the menu and all its offers. */
  currency: string;
  /** Schema.org type, e.g. Bakery. Defaults to LocalBusiness. */
  type?: string;
  id?: string;
  description?: string;
  logo?: string;
  city?: string;
}

export interface CatalogPickup {
  method: string;
  date: string;
  time: string;
  timeZone: string;
  /** Only a location approved for publication, e.g. the city or public counter. */
  publicLocation?: string;
}

export interface CatalogProduct<HideInventory extends boolean = false> {
  name: string;
  /** Merchant-approved public copy for this product, shared by the menu and detail page. */
  description?: string;
  url: string;
  sku: string;
  image?: string;
  /** Decimal major units, e.g. "7.25". The host owns rounding and pricing. */
  price: string;
  inventory: number;
  /** Omit the exact count from offers. Inventory still determines availability and pickup. */
  hideInventoryLevel?: HideInventory;
  /** Public options such as size or slicing. */
  properties?: readonly { name: string; value: string }[];
  /** Omit for unrestricted inventory. Pass [] if pickup cannot be promised. */
  pickups?: readonly CatalogPickup[];
}

const schema = 'https://schema.org';

function label(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Expected a nonempty public catalog string.');
  return value;
}

function publicUrl(value: string, base?: string) {
  const url = new URL(label(value), base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new TypeError('Expected a public HTTP(S) catalog URL.');
  }
  return url.href;
}

function seller(business: CatalogBusiness) {
  if (typeof business.currency !== 'string' || !/^[A-Z]{3}$/.test(business.currency)) {
    throw new TypeError('Expected a three-letter uppercase currency code.');
  }
  return {
    '@id': publicUrl(business.id ?? '#business', business.url),
    '@type': label(business.type ?? 'LocalBusiness'),
    name: label(business.name),
  };
}

function property(name: string, value: string) {
  return { '@type': 'PropertyValue', name: label(name), value: label(value) };
}

type Stock = { inventoryLevel: { '@type': string; value: number } };

// Keep the count required for callers whose input never hides it.
function stock<P extends CatalogProduct<boolean>>(item: P): P extends CatalogProduct
  ? Stock : Partial<Stock>;
function stock(item: CatalogProduct<boolean>) {
  return item.hideInventoryLevel ? {} : {
    inventoryLevel: { '@type': 'QuantitativeValue', value: item.inventory },
  };
}

function product<P extends CatalogProduct<boolean>, S extends { '@id': string }>(business: CatalogBusiness, item: P, vendor: S) {
  if (!Number.isSafeInteger(item.inventory) || item.inventory < 0) throw new TypeError('Expected nonnegative whole inventory.');
  if (typeof item.price !== 'string' || !/^\d+(?:\.\d+)?$/.test(item.price)) {
    throw new TypeError('Expected a nonnegative decimal price.');
  }
  const url = publicUrl(item.url, business.url);
  const slots = item.inventory > 0 ? item.pickups : undefined;
  const availability = item.inventory === 0 ? schema + '/OutOfStock'
    : slots?.length === 0 ? undefined : schema + '/InStock';
  // A pickup is neither an opening hour nor the end of the offer's validity.
  // Only project explicitly published fields, even for structurally wider data.
  const additionalProperty = [
    ...(item.properties ?? []).map(p => property(p.name, p.value)),
    ...(slots ?? []).map(slot => property(
      label(slot.method) + ' pickup (' + label(slot.timeZone) + ')',
      [label(slot.date), label(slot.time), ...(slot.publicLocation ? [label(slot.publicLocation)] : [])].join(' · '),
    )),
  ];
  return {
    '@id': publicUrl('#product', url), name: label(item.name), url, sku: label(item.sku),
    ...(item.description !== undefined && { description: label(item.description) }),
    ...(item.image && { image: publicUrl(item.image, url) }),
    ...(additionalProperty.length > 0 && { additionalProperty }),
    offers: {
      '@type': 'Offer', url, priceCurrency: business.currency, price: item.price,
      ...stock(item),
      ...(availability && { availability }),
      ...(slots?.length && { availableDeliveryMethod: schema + '/OnSitePickup' }),
      seller: vendor,
    },
  };
}

/** Schema.org Product with an embedded seller for a standalone product page. */
export function catalogProductJsonLd<P extends CatalogProduct<boolean>>(business: CatalogBusiness, item: P) {
  return { '@context': schema, '@type': 'Product', ...product(business, item, seller(business)) };
}

/** Undefined items mean data was unavailable. An empty array publishes an empty menu. */
export function catalogMenuJsonLd<P extends CatalogProduct<boolean>>(business: CatalogBusiness, items: readonly P[] | undefined, menuName = 'Menu') {
  const vendor = seller(business);
  return {
    '@context': schema, ...vendor, url: publicUrl(business.url), currenciesAccepted: business.currency,
    ...(business.description && { description: label(business.description) }),
    ...(business.logo && { logo: publicUrl(business.logo, business.url) }),
    ...(business.city && { areaServed: { '@type': 'City', name: label(business.city) } }),
    ...(items && { hasMenu: {
      '@type': 'Menu', '@id': publicUrl('#menu', business.url), name: label(menuName),
      hasMenuItem: items.map(item => ({
        '@type': ['MenuItem', 'Product'], ...product(business, item, { '@id': vendor['@id'] }),
      })),
    } }),
  };
}

/** JSON for the text of a script[type="application/ld+json"] element. */
export function serializeJsonLd(data: object): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
