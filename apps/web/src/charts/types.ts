import type {
  ComparisonComposition,
  SeriesDirection,
  SeriesRelation,
  SeriesTransform,
  UnitFormat,
} from "@enoki/core";

export type SeriesChartLine = {
  readonly label: string;
  readonly nodeId: string;
  readonly metricKey: string;
  readonly transform?: SeriesTransform | undefined;
  readonly scale?: number | undefined;
  readonly direction?: SeriesDirection | undefined;
  readonly status?: "available" | "insufficient" | undefined;
  readonly points?: ReadonlyArray<readonly [number, number | null]> | undefined;
  readonly buckets?:
    | ReadonlyArray<readonly [number, number, number | null]>
    | undefined;
};

export type SeriesChartCapacity =
  | number
  | {
      readonly value: number;
      readonly label?: string | undefined;
    };

export type SeriesChartInput = {
  readonly blockId: string;
  readonly title: string;
  readonly at?: number | undefined;
  readonly unit?: UnitFormat | undefined;
  readonly stale: boolean;
  readonly windowSeconds?: number | undefined;
  readonly bucketSeconds?: number | undefined;
  readonly relation?: SeriesRelation | undefined;
  readonly capacity?: SeriesChartCapacity | undefined;
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly lines: readonly SeriesChartLine[];
};

export type ComparisonChartField = {
  readonly key: string;
  readonly label: string;
  readonly direction?: SeriesDirection | undefined;
};

export type ComparisonChartItem =
  | {
      readonly label: string;
      readonly value?: number | undefined;
    }
  | {
      readonly label: string;
      readonly values: Readonly<Record<string, number | null>>;
      readonly total?: number | undefined;
    };

export type ComparisonChartInput = {
  readonly blockId: string;
  readonly title: string;
  readonly at?: number | undefined;
  readonly unit?: UnitFormat | undefined;
  readonly stale: boolean;
  readonly partial?: boolean | undefined;
  readonly composition?: ComparisonComposition | undefined;
  readonly total?: number | undefined;
  readonly fields?: readonly ComparisonChartField[] | undefined;
  readonly items: readonly ComparisonChartItem[];
};

export type ChartLegendItem = {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly missing?: boolean | undefined;
  readonly detail?: string | undefined;
  readonly detailTitle?: string | undefined;
};

export type ChartTimeWindow = {
  readonly from: number;
  readonly to: number;
};

export type ChartZoomRange = {
  readonly startValue: number;
  readonly endValue: number;
};

export type ChartRenderSpec =
  | { readonly kind: "series"; readonly data: SeriesChartInput }
  | { readonly kind: "comparison"; readonly data: ComparisonChartInput };
