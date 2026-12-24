"""Compare the peer-district KNN model with simpler predictors, for the Computing Intelligence report.

Every model predicts a district's log yield for one crop and season WITHOUT using any yield of that
district (leave-one-district-out). Models with settings choose them inside the loop, on the other
districts only (nested validation), so no setting is picked on a case it is scored on.

Metrics are pooled over all cases on log yield: MAE, MSE, RMSE, and R2 within crop-season (the share
of the variation BETWEEN districts that is explained; differences between crops do not count).
The 95% intervals and the test resample / compare whole districts, because the cases of one district
are not independent.

Writes data/processed/model_comparison.json.   Usage:  python src/model_comparison.py
"""
import json
from itertools import product

import numpy as np
from scipy import stats

from peer_districts import (DISTRICTS, K_OPTIONS, LOCATION_WEIGHTS, centroids, load, zscore)
from sas_tables import DISTRICT_PROVINCE, PROCESSED, shown
from yield_gaps import CROPS, SEASONS

SEED, BOOT = 2025, 5000
D = len(DISTRICTS)


def neighbour_orders(areas, cents, kind, w=1.0):
    """Per season: for each district, all other districts from most to least similar."""
    loc = np.array([cents[d] for d in DISTRICTS])
    out = []
    for s in SEASONS:
        mix = np.array([[areas.get((s, d, c), 0.0) for c in CROPS] for d in DISTRICTS])
        mix = mix / mix.sum(axis=1, keepdims=True)
        f = {"both": lambda: np.hstack([zscore(mix), w * zscore(loc)]), "mix": lambda: zscore(mix),
             "location": lambda: zscore(loc), "unscaled": lambda: np.hstack([mix, w * loc])}[kind]()
        dist = np.sqrt(((f[:, None] - f[None]) ** 2).sum(axis=2))
        out.append(np.array([[j for j in np.argsort(dist[i]) if j != i] for i in range(D)]))
    return out


def knn(Y, orders, k):
    """Leave-one-out predictions, season x crop x district, for a yield cube with NaN = no reliable yield."""
    P = np.full(Y.shape, np.nan)
    for s, order in enumerate(orders):
        near = Y[s][:, order]                              # crop x district x neighbours, nearest first
        have = ~np.isnan(near)
        use = have & (have.cumsum(axis=2) <= k)            # the k nearest with a reliable yield
        mean = np.where(use, near, 0).sum(axis=2) / np.maximum(use.sum(axis=2), 1)
        enough = (~np.isnan(Y[s])).sum(axis=1) >= k + 2
        P[s] = np.where(enough[:, None], mean, np.nan)     # also predicts districts whose yield is hidden
    return P


def nested_knn(Y, grid):
    """For each district: hide it, choose the setting with the lowest error on the others, predict it."""
    P, chosen = np.full(Y.shape, np.nan), []
    for i in range(D):
        hidden = Y.copy()
        hidden[:, :, i] = np.nan
        preds = [(knn(hidden, orders, k), name, k) for name, orders, k in grid]
        maes = [np.nanmean(np.abs(p - hidden)) for p, _, _ in preds]
        lowest = min(maes)                      # same rule as peer_districts.py: simplest within 1%
        p, name, k = min((pr for pr, m in zip(preds, maes) if m <= lowest * 1.01), key=lambda t: (t[2], t[1]))
        P[:, :, i] = p[:, :, i]
        chosen.append((k, name))
    return P, chosen


def group_mean(Y, groups=None):
    P = np.full(Y.shape, np.nan)
    for s, c, i in product(*map(range, Y.shape)):
        have = ~np.isnan(Y[s, c])
        have[i] = False
        if not have.any():
            continue
        same = have & (groups == groups[i]) if groups is not None else have
        P[s, c, i] = Y[s, c][same if same.any() else have].mean()
    return P


def main():
    yields, areas = load()
    cents = centroids()
    Y = np.array([[[np.log(yields[(s, c, d)]) if (s, c, d) in yields else np.nan for d in DISTRICTS]
                   for c in CROPS] for s in SEASONS])
    provinces = np.array([DISTRICT_PROVINCE[d] for d in DISTRICTS])
    both = [(w, neighbour_orders(areas, cents, "both", w), k) for k in K_OPTIONS for w in LOCATION_WEIGHTS]
    only = lambda kind: [(kind, neighbour_orders(areas, cents, kind), k) for k in K_OPTIONS]

    P, settings = {}, {}
    P["national mean"], P["province mean"] = group_mean(Y), group_mean(Y, provinces)
    for name, grid in [("KNN location only", only("location")), ("KNN crop mix only", only("mix")),
                       ("KNN unscaled", only("unscaled")), ("KNN proposed", both)]:
        P[name], settings[name] = nested_knn(Y, grid)

    # Score every model on exactly the same cases.
    ok = ~np.isnan(Y) & np.all([~np.isnan(p) for p in P.values()], axis=0)
    s_i, c_i, d_i = np.where(ok)
    y = Y[ok]
    cell = s_i * len(CROPS) + c_i
    centre = np.array([y[cell == g].mean() for g in cell])
    sst = (y - centre) ** 2
    base = np.abs(y - P["national mean"][ok])
    rng = np.random.default_rng(SEED)
    weights = np.array([np.bincount(rng.integers(0, D, D), minlength=D) for _ in range(BOOT)])
    per_district = lambda v: np.bincount(d_i, v, minlength=D)
    n_d = per_district(np.ones(len(y)))

    result = {"n": int(len(y)), "seed": SEED, "bootstrap": BOOT, "models": {}}
    for name, p in P.items():
        e = y - p[ok]
        a = np.abs(e)
        mae_b = weights @ per_district(a) / (weights @ n_d)
        red_b = 100 * (1 - weights @ per_district(a) / (weights @ per_district(base)))
        r = {"MAE": a.mean(), "MSE": (e ** 2).mean(), "RMSE": np.sqrt((e ** 2).mean()),
             "R2_within": 1 - (e ** 2).sum() / sst.sum(), "MAE_ci": np.percentile(mae_b, [2.5, 97.5]).tolist(),
             "median_abs_pct_error": 100 * np.median(np.abs(np.exp(-e) - 1)),
             "reduction_pct": 100 * (1 - a.mean() / base.mean()), "reduction_ci": np.percentile(red_b, [2.5, 97.5]).tolist()}
        if name != "national mean":
            diff = per_district(base - a) / n_d
            r["districts_better"] = int((diff > 0).sum())
            r["wilcoxon_p"] = float(stats.wilcoxon(diff).pvalue)
        if name in settings:
            r["settings_chosen"] = {f"k={k}, {w}": settings[name].count((k, w)) for k, w in sorted(set(settings[name]), key=str)}
        result["models"][name] = {k: (float(v) if isinstance(v, np.floating) else v) for k, v in r.items()}

    # Proposed model by crop, and its cases (for the report's figures).
    a = np.abs(y - P["KNN proposed"][ok])
    result["by_crop"] = {c: {"n": int((c_i == j).sum()), "mae_knn": float(a[c_i == j].mean()), "mae_national": float(base[c_i == j].mean())}
                         for j, c in enumerate(CROPS) if (c_i == j).any()}
    result["by_district"] = {d: {"mae_knn": float(a[d_i == i].mean()), "mae_national": float(base[d_i == i].mean())} for i, d in enumerate(DISTRICTS)}
    result["cases"] = [[SEASONS[s], CROPS[c], DISTRICTS[d], round(float(v), 4), round(float(q), 4)]
                       for s, c, d, v, q in zip(s_i, c_i, d_i, y, P["KNN proposed"][ok])]
    # Tuning curve at location weight 1, and the whole grid (all districts, as in peer_districts.py).
    result["grid"] = [[k, w, float(np.nanmean(np.abs(knn(Y, orders, k) - Y)))] for w, orders, k in both]
    d1 = neighbour_orders(areas, cents, "both", 1.0)
    result["k_curve"] = [[k, float(np.nanmean(np.abs(knn(Y, d1, k) - Y)))] for k in range(1, 11)]

    out = PROCESSED / "model_comparison.json"
    out.write_text(json.dumps(result, indent=1), encoding="utf-8")
    for name, r in result["models"].items():
        print(name, {k: (round(v, 4) if isinstance(v, float) else v) for k, v in r.items()})
    print("n", result["n"], "| k curve", [(k, round(m, 4)) for k, m in result["k_curve"]])
    print("by crop", {c: round(100 * (1 - v["mae_knn"] / v["mae_national"])) for c, v in result["by_crop"].items()})
    print(f"Wrote {shown(out)}")


if __name__ == "__main__":
    main()
