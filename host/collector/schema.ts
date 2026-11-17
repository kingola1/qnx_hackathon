import fs from "node:fs";
import path from "node:path";
import type { DecodedField, DecodedPayload } from "./types";

export type SchemaFieldType = "uint32" | "int32" | "uint64";

export interface SchemaBit {
  name: string;
  bit: number;
  value: number;
}

/** The schema file is the single source of truth for the payload layout. */
export interface SchemaField {
  name: string;
  offset: number;
  type: SchemaFieldType;
  min?: number;
  max?: number;
  expectedHex?: string;
  expectedLabel?: string;
  bits?: SchemaBit[];
  description?: string;
}

export interface SensorSchema {
  name: string;
  size: number;
  endianness: "little";
  fields: SchemaField[];
}

function loadSchema(): SensorSchema {
  const candidates = [
    path.resolve(__dirname, "..", "..", "schemas", "sensor.json"),
    path.resolve(process.cwd(), "schemas", "sensor.json"),
    path.resolve(__dirname, "..", "schemas", "sensor.json"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as SensorSchema;
      if (parsed.endianness !== "little" || !Array.isArray(parsed.fields)) {
        throw new Error(`Invalid sensor schema at ${candidate}`);
      }
      return parsed;
    }
  }
  throw new Error(`Cannot find schemas/sensor.json (tried: ${candidates.join(", ")})`);
}

export const sensorSchema = loadSchema();

function fieldSize(type: SchemaFieldType): number {
  return type === "uint64" ? 8 : 4;
}

function readField(buffer: Buffer, field: SchemaField): number | string {
  switch (field.type) {
    case "uint32":
      return buffer.readUInt32LE(field.offset);
    case "int32":
      return buffer.readInt32LE(field.offset);
    case "uint64":
      return buffer.readBigUInt64LE(field.offset).toString();
  }
}

export function decodePayload(hex: string): DecodedPayload {
  const errors: string[] = [];
  const clean = hex.trim().replace(/\s+/g, "");
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    return {
      size: 0,
      fields: [],
      values: {},
      errors: ["data is not a valid hex string"],
      // No field could be read, so no schema field name can be blamed.
      fieldErrors: [],
    };
  }

  const buffer = Buffer.from(clean, "hex");
  if (buffer.length < sensorSchema.size) {
    errors.push(`payload too short: ${buffer.length} bytes, expected ${sensorSchema.size}`);
  }

  const fields: DecodedField[] = [];
  const values: Record<string, number | string> = {};
  // Built from the same per-field checks that append to `errors` below, so the
  // structured names and the human-readable messages can never disagree.
  const fieldErrors: string[] = [];

  for (const field of sensorSchema.fields) {
    const issues: string[] = [];
    let value: number | string = "";

    if (field.offset + fieldSize(field.type) > buffer.length) {
      issues.push("field outside payload");
      errors.push(`${field.name}: field outside payload`);
    } else {
      value = readField(buffer, field);

      if (field.expectedHex !== undefined && typeof value === "number") {
        const expected = Number.parseInt(field.expectedHex, 16);
        if (value !== expected) {
          const label = field.expectedLabel ?? field.expectedHex;
          const issue = `bad ${field.name}: expected ${label} (0x${field.expectedHex}), got 0x${value.toString(16)}`;
          issues.push(issue);
          errors.push(issue);
        }
      }
      if (typeof value === "number") {
        if (field.min !== undefined && value < field.min) {
          const issue = `${field.name} ${value} below minimum ${field.min}`;
          issues.push(issue);
          errors.push(issue);
        }
        if (field.max !== undefined && value > field.max) {
          const issue = `${field.name} ${value} above maximum ${field.max}`;
          issues.push(issue);
          errors.push(issue);
        }
        for (const bit of field.bits ?? []) {
          const actual = (value >>> bit.bit) & 1;
          if (actual !== bit.value) {
            const issue = `${field.name}.${bit.name} not set`;
            issues.push(issue);
            errors.push(issue);
          }
        }
      }
    }

    if (issues.length > 0) fieldErrors.push(field.name);
    fields.push({
      name: field.name,
      offset: field.offset,
      type: field.type,
      value,
      valid: issues.length === 0,
      issues,
    });
    values[field.name] = value;
  }

  return { size: buffer.length, fields, values, errors, fieldErrors };
}
