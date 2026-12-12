import { Crypto } from "@common/crypto";
import { AllNetMaintenanceError, type AllNetService, catchNetworkError, FailedToDecryptError } from "@common/error";
import { CHUNITHM_MAINTENANCE, type MaintenanceSchedule } from "@common/maintenance";
import { type Chart, Difficulty } from "gcm-database/chunithm";
import type { Database } from "gcm-database-otogedb/chunithm";
import { BaseScoreAdapter, type DataOrError } from "maidraw";
import { AchievementTypes, ChainLamp, type ChunithmScoreAdapter, ClearLamp, ComboLamp, type Score } from "maidraw/chunithm";
import { CHUNITHMRating } from "rg-stats";
import { ChunithmNetScraper } from "./lib/scraper/chunithm";
import type { NetScore } from "./lib/scraper/types";

export class ChunithmNetAdapter extends BaseScoreAdapter implements ChunithmScoreAdapter {
    protected scraper = new ChunithmNetScraper();

    public readonly maintenanceSchedule: MaintenanceSchedule = CHUNITHM_MAINTENANCE;
    protected readonly netService: AllNetService = "chunithm";
    public get allNetMaintenanceError() {
        return new AllNetMaintenanceError(this.maintenanceSchedule.getCurrentOrNextWindow(), this.netService);
    }

    async getPlayerInfo(token: string, _type: "new" | "recents") {
        return catchNetworkError(this.netService, async () => {
            const maintenance = this.maintenanceSchedule.getCurrentWindow();
            if (maintenance) return { err: new AllNetMaintenanceError(maintenance, this.netService) };
            if (!Crypto.global) Crypto.global = await Crypto.new();
            const decrypted = await Crypto.global.decrypt(token);
            if (!decrypted) return { err: new FailedToDecryptError() };
            const { segaId, password } = decrypted;
            const cached = await this.cache.get(`profile-${segaId}`);
            if (cached) return { data: cached as { name: string; rating: number } };
            const cookies = await this.scraper.login(segaId, password);
            if (cookies.err) return cookies;
            const profile = await this.scraper.getProfile(cookies.data);
            if (profile.err) return profile;
            const res = {
                name: profile.data.name,
                rating: profile.data.rating,
            };
            this.cache.put(`profile-${segaId}`, res, 5 * 60 * 1000);
            return { data: res };
        });
    }
    async getPlayerProfilePicture(token: string): Promise<DataOrError<Buffer>> {
        return catchNetworkError(this.netService, async () => {
            const maintenance = this.maintenanceSchedule.getCurrentWindow();
            if (maintenance) return { err: new AllNetMaintenanceError(maintenance, this.netService) };
            if (!Crypto.global) Crypto.global = await Crypto.new();
            const decrypted = await Crypto.global.decrypt(token);
            if (!decrypted) return { err: new FailedToDecryptError() };
            const { segaId, password } = decrypted;
            const cached = await this.cache.get(`profile-picture-${segaId}`);
            if (cached) return { data: cached as Buffer };
            const cookies = await this.scraper.login(segaId, password);
            if (cookies.err) return cookies;
            const picture = await this.scraper.getProfilePicture(cookies.data);
            if (picture.err) return picture;
            this.cache.put(`profile-picture-${segaId}`, picture.data, 30 * 60 * 1000);
            return picture;
        });
    }
    async getPlayerScore(token: string, chartIdentifier: string): Promise<DataOrError<Record<Difficulty, Score | null>>> {
        const { data: scores, err } = await this.getAllScores(token);
        if (err) return { err };
        const res = Object.fromEntries(Object.values(Difficulty).map((difficulty) => [difficulty, null])) as Record<Difficulty, Score | null>;
        for (const score of scores) {
            if (score.dbChart?.identifier === chartIdentifier) res[score.dbChart.difficulty] = this.toMaidrawScore(score);
        }
        return { data: res };
    }
    private database: Database;
    constructor({
        name = "chunithm-net-adapter",
        database,
    }: {
        name?: string;
        database: Database;
    }) {
        super({ name });
        this.database = database;
    }

    /**
     * Every score of the player, scraped once and shared by every method for a while.
     */
    private async getAllScores(token: string): Promise<DataOrError<NetScore[]>> {
        return catchNetworkError(this.netService, async () => {
            const maintenance = this.maintenanceSchedule.getCurrentWindow();
            if (maintenance) return { err: new AllNetMaintenanceError(maintenance, this.netService) };
            if (!Crypto.global) Crypto.global = await Crypto.new();
            const decrypted = await Crypto.global.decrypt(token);
            if (!decrypted) return { err: new FailedToDecryptError() };
            const { segaId, password } = decrypted;

            const cached = await this.cache.get(`all-scores-${segaId}`);
            if (cached) return { data: cached as NetScore[] };

            const cookies = await this.scraper.login(segaId, password);
            if (cookies.err) return cookies;
            const scores = await this.scraper.getAllScores(cookies.data, this.database);
            this.cache.put(`all-scores-${segaId}`, scores, 5 * 60 * 1000);
            return { data: scores };
        });
    }

    async getPlayerBest50(token: string): Promise<DataOrError<{ new: Score[]; old: Score[]; best?: Score[] }>> {
        const { data: scores, err } = await this.getAllScores(token);
        if (err) return { err };
        const rawBest = this.scraper.splitBest(scores);
        const newScores = rawBest.new.map((v) => this.toMaidrawScore(v)).sort(ChunithmNetAdapter.byRating);
        const oldScores = rawBest.old.map((v) => this.toMaidrawScore(v)).sort(ChunithmNetAdapter.byRating);
        const best50 = {
            new: newScores.slice(0, 20),
            old: oldScores.slice(0, 30),
        };
        return {
            data: {
                ...best50,
                best: best50.new.concat(best50.old).sort(ChunithmNetAdapter.byRating),
            },
        };
    }

    async getPlayerRecent40(token: string): Promise<DataOrError<{ recent: Score[]; best: Score[] }>> {
        return catchNetworkError(this.netService, async () => {
            const maintenance = this.maintenanceSchedule.getCurrentWindow();
            if (maintenance) return { err: new AllNetMaintenanceError(maintenance, this.netService) };
            if (!Crypto.global) Crypto.global = await Crypto.new();
            const decrypted = await Crypto.global.decrypt(token);
            if (!decrypted) return { err: new FailedToDecryptError() };
            const { segaId, password } = decrypted;

            const cached = await this.cache.get(`recent40-${segaId}`);
            if (cached) return { data: cached as { recent: Score[]; best: Score[] } };

            const allScores = await this.getAllScores(token);
            if (allScores.err) return allScores;
            const cookies = await this.scraper.login(segaId, password);
            if (cookies.err) return cookies;
            const rawRecent = await this.scraper.getRecent(cookies.data, this.database);
            if (rawRecent.err) return rawRecent;

            const best = allScores.data
                .map((v) => this.toMaidrawScore(v))
                .sort(ChunithmNetAdapter.byRating)
                .slice(0, 30);
            const recent = rawRecent.data.map((v) => this.toMaidrawScore(v)).slice(0, 10);
            const recent40 = { recent, best };
            this.cache.put(`recent40-${segaId}`, recent40, 5 * 60 * 1000);
            return { data: recent40 };
        });
    }

    private static byRating(a: Score, b: Score) {
        return b.rating - a.rating || b.score - a.score;
    }

    private static getAchievementRank(score: number) {
        if (score >= 1009000) return AchievementTypes.SSSP;
        else if (score >= 1007500) return AchievementTypes.SSS;
        else if (score >= 1005000) return AchievementTypes.SSP;
        else if (score >= 1000000) return AchievementTypes.SS;
        else if (score >= 990000) return AchievementTypes.SP;
        else if (score >= 975000) return AchievementTypes.S;
        else if (score >= 950000) return AchievementTypes.AAA;
        else if (score >= 925000) return AchievementTypes.AA;
        else if (score >= 900000) return AchievementTypes.A;
        else if (score >= 800000) return AchievementTypes.BBB;
        else if (score >= 700000) return AchievementTypes.BB;
        else if (score >= 600000) return AchievementTypes.B;
        else if (score >= 500000) return AchievementTypes.C;
        else return AchievementTypes.D;
    }
    private static getComboLamp(combo: string) {
        switch (combo) {
            case "fullcombo":
                return ComboLamp.FULL_COMBO;
            case "alljustice":
                return ComboLamp.ALL_JUSTICE;
            case "alljusticecritical":
                return ComboLamp.ALL_JUSTICE_CRITICAL;
            default:
                return ComboLamp.NONE;
        }
    }
    private static getChainLamp(chain: string) {
        switch (chain) {
            case "fullchain":
                return ChainLamp.FULL_CHAIN;
            case "fullchain2":
                return ChainLamp.FULL_CHAIN_JUSTICE;
            default:
                return ChainLamp.NONE;
        }
    }
    private static getClearLamp(clear: string) {
        switch (clear) {
            case "clear":
                return ClearLamp.CLEAR;
            case "failed":
                return ClearLamp.FAILED;
            case "hard":
                return ClearLamp.HARD;
            case "brave":
                return ClearLamp.BRAVE;
            case "absolute":
                return ClearLamp.ABSOLUTE;
            case "catastrophy":
                return ClearLamp.CATASTROPHY;
            default:
                return ClearLamp.NONE;
        }
    }
    private toMaidrawScore(score: NetScore): Score {
        const level =
            score.dbChart?.internalLevel ??
            (() => {
                const displayed = score.dbChart?.level ?? "";
                if (displayed.includes("+")) {
                    return parseInt(displayed, 10) + 0.5;
                } else {
                    return parseInt(displayed, 10) || 0;
                }
            })();
        return {
            chart: score.dbChart ?? ChunithmNetAdapter.fallbackChart(score),
            score: score.score,
            rank: ChunithmNetAdapter.getAchievementRank(score.score),
            combo: ChunithmNetAdapter.getComboLamp(score.combo),
            chain: ChunithmNetAdapter.getChainLamp(score.chain),
            clear: ChunithmNetAdapter.getClearLamp(score.clear),
            rating: CHUNITHMRating.calculate(score.score, level),
        };
    }
    private static fallbackChart(score: NetScore): Chart {
        return {
            identifier: `unknown-chart-${score.name}`,
            title: score.name,
            artist: "",
            difficulty: score.difficulty as Difficulty,
            level: "",
            notes: { tap: 0, hold: 0, slide: 0, air: 0, flick: 0 },
            bpm: [0],
            designer: "-",
            optionalData: {},
        };
    }
}
