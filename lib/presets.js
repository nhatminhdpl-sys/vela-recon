/**
 * Built-in Column Mapping Presets and localStorage CRUD Helpers for Vela Recon.
 * Zero-dependency ES module (Node 18+ & modern browsers).
 */

import { createLocalStorageAdapter } from './license.js';

export const PRESETS_STORAGE_KEY = 'vela_recon_presets_v1';

export const BUILT_IN_PRESETS = Object.freeze([
  {
    id: 'generic-bank-vs-merchant',
    name: 'Generic Bank vs Merchant',
    description: 'Bank settlement statement (Credit/Debit or Amount) vs Merchant order ledger',
    builtIn: true,
    sourceA: {
      label: 'Bank Statement',
      mapping: {
        id: 'Reference',
        amount: 'Amount',
        debit: 'Debit',
        credit: 'Credit',
        date: 'Posting Date',
        currency: 'Currency',
        status: 'Type',
        fee: 'Fee',
      },
      locale: 'auto',
      dateFormat: 'auto',
    },
    sourceB: {
      label: 'Merchant Orders',
      mapping: {
        id: 'Transaction ID',
        amount: 'Amount',
        date: 'Created At',
        currency: 'Currency',
        status: 'Status',
        fee: 'Fee',
      },
      locale: 'auto',
      dateFormat: 'auto',
    },
  },
  {
    id: 'stripe-payouts-vs-ledger',
    name: 'Stripe Payouts vs Ledger',
    description: 'Stripe Balance / Payout export vs internal accounting ledger',
    builtIn: true,
    sourceA: {
      label: 'Stripe Balance CSV',
      mapping: {
        id: 'balance_transaction_id',
        amount: 'amount',
        fee: 'fee',
        net: 'net',
        currency: 'currency',
        date: 'created',
        status: 'type',
      },
      locale: 'us',
      dateFormat: 'auto',
    },
    sourceB: {
      label: 'Internal Ledger',
      mapping: {
        id: 'transaction_id',
        amount: 'amount',
        fee: 'fee',
        currency: 'currency',
        date: 'created_at',
        status: 'status',
      },
      locale: 'auto',
      dateFormat: 'auto',
    },
  },
  {
    id: 'paypal-activity-vs-orders',
    name: 'PayPal Activity vs Orders',
    description: 'PayPal activity settlement report vs OMS / Storefront orders',
    builtIn: true,
    sourceA: {
      label: 'PayPal Activity CSV',
      mapping: {
        id: 'Transaction ID',
        amount: 'Gross',
        fee: 'Fee',
        net: 'Net',
        currency: 'Currency',
        date: 'Date',
        status: 'Status',
      },
      locale: 'us',
      dateFormat: 'mdy',
    },
    sourceB: {
      label: 'Store Orders CSV',
      mapping: {
        id: 'Transaction ID',
        amount: 'Total',
        currency: 'Currency',
        date: 'Order Date',
        status: 'Status',
      },
      locale: 'auto',
      dateFormat: 'auto',
    },
  },
]);

function resolveStorage(storage) {
  if (!storage) return createLocalStorageAdapter();
  if (typeof storage.get === 'function' && typeof storage.set === 'function') {
    return storage;
  }
  if (typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    return createLocalStorageAdapter(storage);
  }
  return createLocalStorageAdapter();
}

export function getBuiltInPresets() {
  return BUILT_IN_PRESETS.map((p) => structuredClone(p));
}

export function getPresetById(id, customPresets = []) {
  const foundBuiltIn = BUILT_IN_PRESETS.find((p) => p.id === id);
  if (foundBuiltIn) return structuredClone(foundBuiltIn);
  const foundCustom = Array.isArray(customPresets)
    ? customPresets.find((p) => p && p.id === id)
    : null;
  return foundCustom ? structuredClone(foundCustom) : null;
}

export async function loadCustomPresets(deps = {}) {
  const storage = resolveStorage(deps.storage);
  const saved = await storage.get(PRESETS_STORAGE_KEY);
  if (!Array.isArray(saved)) return [];
  return saved.filter((item) => item && typeof item === 'object' && typeof item.id === 'string');
}

export async function saveCustomPreset(preset, deps = {}) {
  if (!deps.isPro) {
    throw new Error('Pro license required to save custom mapping presets');
  }
  if (!preset || typeof preset !== 'object' || !preset.name || !String(preset.name).trim()) {
    throw new Error('Preset name is required');
  }

  const storage = resolveStorage(deps.storage);
  const existing = await loadCustomPresets({ storage });
  const id =
    preset.id && String(preset.id).trim()
      ? String(preset.id).trim()
      : `custom-${String(preset.name)
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || Date.now()}`;

  const cleanPreset = {
    id,
    name: String(preset.name).trim(),
    description: preset.description ? String(preset.description).trim() : '',
    builtIn: false,
    sourceA: preset.sourceA ? structuredClone(preset.sourceA) : { mapping: {} },
    sourceB: preset.sourceB ? structuredClone(preset.sourceB) : { mapping: {} },
    updatedAt: typeof deps.now === 'function' ? deps.now() : Date.now(),
  };

  const next = existing.filter((p) => p.id !== id);
  next.push(cleanPreset);
  await storage.set(PRESETS_STORAGE_KEY, next);
  return cleanPreset;
}

export async function deleteCustomPreset(id, deps = {}) {
  if (!deps.isPro) {
    throw new Error('Pro license required to delete custom mapping presets');
  }
  const storage = resolveStorage(deps.storage);
  const existing = await loadCustomPresets({ storage });
  const next = existing.filter((p) => p.id !== id);
  await storage.set(PRESETS_STORAGE_KEY, next);
  return next;
}

export async function getAllPresets(deps = {}) {
  const custom = await loadCustomPresets(deps);
  return [...getBuiltInPresets(), ...custom];
}
