import { z } from "zod";

export interface AssetDescriptor {
  code: string;
  decimals: number;
  issuer?: string;
}

export class Amount {
  private constructor(
    readonly units: bigint,
    readonly asset: AssetDescriptor,
  ) {}

  static ofUnits(units: bigint, asset: AssetDescriptor): Amount {
    if (units < 0n) throw new Error("Amount units cannot be negative");
    return new Amount(units, asset);
  }

  static fromString(value: string, asset: AssetDescriptor): Amount {
    if (!/^\d+(?:\.\d+)?$/.test(value)) throw new Error("Invalid amount");
    const [whole, fraction = ""] = value.split(".");
    if (fraction.length > asset.decimals) throw new Error("Amount exceeds asset decimals");
    const scale = 10n ** BigInt(asset.decimals);
    const units = BigInt(whole) * scale + (fraction ? BigInt(fraction.padEnd(asset.decimals, "0")) : 0n);
    return Amount.ofUnits(units, asset);
  }

  private assertSameAsset(other: Amount): void {
    if (this.asset.code !== other.asset.code ||
        this.asset.decimals !== other.asset.decimals ||
        this.asset.issuer !== other.asset.issuer) {
      throw new Error("Cannot operate on amounts for different assets");
    }
  }

  add(other: Amount): Amount {
    this.assertSameAsset(other);
    return Amount.ofUnits(this.units + other.units, this.asset);
  }

  subtract(other: Amount): Amount {
    this.assertSameAsset(other);
    if (other.units > this.units) throw new Error("Amount subtraction underflow");
    return Amount.ofUnits(this.units - other.units, this.asset);
  }

  multiplyBps(bps: bigint | number): Amount {
    const value = typeof bps === "number" ? BigInt(bps) : bps;
    if (value < 0n) throw new Error("Basis points cannot be negative");
    return Amount.ofUnits((this.units * value) / 10_000n, this.asset);
  }

  format(): string {
    const scale = 10n ** BigInt(this.asset.decimals);
    const whole = this.units / scale;
    const fraction = (this.units % scale).toString().padStart(this.asset.decimals, "0").replace(/0+$/, "");
    return fraction ? `${whole}.${fraction}` : whole.toString();
  }

  toJSON(): { units: string; asset: AssetDescriptor } {
    return { units: this.units.toString(), asset: this.asset };
  }
}

export const assetDescriptorSchema = z.object({
  code: z.string().min(1),
  decimals: z.number().int().min(0).max(18),
  issuer: z.string().optional(),
});

export const amountSchema = z.object({
  units: z.string().regex(/^\d+$/),
  asset: assetDescriptorSchema,
}).transform(({ units, asset }) => Amount.ofUnits(BigInt(units), asset));
