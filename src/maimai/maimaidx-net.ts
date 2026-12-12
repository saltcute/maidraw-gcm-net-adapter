import { Crypto } from "@common/crypto";
import { AllNetMaintenanceError, type AllNetService, catchNetworkError, FailedToDecryptError } from "@common/error";
import { ALL_NET_MAINTENANCE, type MaintenanceSchedule } from "@common/maintenance";
import { Difficulty, Type } from "gcm-database/maimai";
import type { Database } from "gcm-database-otogedb/maimai";
import { BaseScoreAdapter, type DataOrError, FailedToFetchError } from "maidraw";
import { AchievementTypes, ComboLamp, type MaimaiScoreAdapter, type Score, SyncLamp } from "maidraw/maimai";
import { MaimaiDXRate } from "rg-stats";
import { MaimaiDxNetScraper } from "./lib/scraper/maimaidx";
import type { NetScore } from "./lib/scraper/types";

export class MaimaiDxNetAdapter extends BaseScoreAdapter implements MaimaiScoreAdapter {
    protected scraper = new MaimaiDxNetScraper();

    public readonly maintenanceSchedule: MaintenanceSchedule = ALL_NET_MAINTENANCE;
    protected readonly netService: AllNetService = "maimaidx";
    public get allNetMaintenanceError() {
        return new AllNetMaintenanceError(this.maintenanceSchedule.getCurrentOrNextWindow(), this.netService);
    }

    async getPlayerInfo(token: string) {
        return catchNetworkError(this.netService, async () => {
            const maintenance = this.maintenanceSchedule.getCurrentWindow();
            if (maintenance) return { err: new AllNetMaintenanceError(maintenance, this.netService) };
            if (!Crypto.global) Crypto.global = await Crypto.new();
            const decrypted = await Crypto.global.decrypt(token);
            if (!decrypted) return { err: new FailedToDecryptError() };
            const { segaId, password } = decrypted;
            const cached = await this.cache.get(`profile-${segaId}`);
            if (cached) return { data: cached };
            const cookies = await this.scraper.login(segaId, password);
            if (cookies.err) return cookies;
            const b50 = await this.getPlayerBest50(token);
            if (b50.err) return b50;
            const profile = await this.scraper.getProfile(cookies.data);
            if (profile.err) return profile;
            const res = {
                name: profile.data.name,
                rating: b50.data.new.concat(b50.data.old).reduce((a, b) => a + Math.trunc(b.dxRating), 0),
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
        const { data: scores, err } = await this.getPlayerScores(token, [chartIdentifier]);
        if (err) return { err };
        const res = Object.fromEntries(Object.values(Difficulty).map((difficulty) => [difficulty, null])) as Record<Difficulty, Score | null>;
        for (const score of scores) res[score.chart.difficulty] = score;
        return { data: res };
    }
    async getPlayerScores(token: string, chartIdentifiers: string[]): Promise<DataOrError<Score[]>> {
        const { data: scores, err } = await this.getAllScores(token);
        if (err) return { err };
        const identifiers = new Set(chartIdentifiers);
        return { data: scores.filter((v) => v.dbChart && identifiers.has(v.dbChart.identifier)).map((v) => this.toMaidrawScore(v)) };
    }
    async getPlayerLevel50(_username: string, _level: number, _page: number, _options?: { percise: boolean }) {
        return { err: new FailedToFetchError("maidraw.adapter.gcm-net", "profile picture", "Unsupported") };
    }
    private database: Database;
    constructor({
        name = "maimaidx-net-adapter",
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

    async getPlayerBest50(token: string): Promise<DataOrError<{ new: Score[]; old: Score[] }>> {
        const { data: scores, err } = await this.getAllScores(token);
        if (err) return { err };
        const rawBest50 = this.scraper.splitBest50(scores);
        const b50 = {
            new: rawBest50.new
                .map((v) => this.toMaidrawScore(v))
                .sort((a, b) => b.dxRating - a.dxRating || b.achievement - a.achievement)
                .slice(0, 15),
            old: rawBest50.old
                .map((v) => this.toMaidrawScore(v))
                .sort((a, b) => b.dxRating - a.dxRating || b.achievement - a.achievement)
                .slice(0, 35),
        };
        return { data: b50 };
    }

    private static getAchievmentRank(achivement: number) {
        if (achivement >= 1005000) return AchievementTypes.SSSP;
        else if (achivement >= 1000000) return AchievementTypes.SSS;
        else if (achivement >= 995000) return AchievementTypes.SSP;
        else if (achivement >= 990000) return AchievementTypes.SS;
        else if (achivement >= 980000) return AchievementTypes.SP;
        else if (achivement >= 970000) return AchievementTypes.S;
        else if (achivement >= 940000) return AchievementTypes.AAA;
        else if (achivement >= 900000) return AchievementTypes.AA;
        else if (achivement >= 800000) return AchievementTypes.A;
        else if (achivement >= 750000) return AchievementTypes.BBB;
        else if (achivement >= 700000) return AchievementTypes.BB;
        else if (achivement >= 600000) return AchievementTypes.B;
        else if (achivement >= 500000) return AchievementTypes.C;
        else return AchievementTypes.D;
    }
    private toMaidrawScore(score: NetScore): Score {
        const level =
            score.dbChart?.internalLevel ??
            (() => {
                if (score.level.includes("+")) {
                    return parseInt(score.level, 10) + 0.6;
                } else {
                    return parseInt(score.level, 10);
                }
            })();
        const achievement = score.score / 10000;
        return {
            chart: score.dbChart
                ? score.dbChart
                : {
                      identifier: `unknown-chart-${score.name}`,
                      title: score.name,
                      difficulty: (() => {
                          return score.difficulty as Difficulty;
                      })(),
                      type: score.mode === "dx" ? Type.DELUXE : Type.STANDARD,
                      artist: "",
                      level: score.level,
                      bpm: [0],
                      designer: "-",
                      notes: {
                          tap: 0,
                          hold: 0,
                          slide: 0,
                          touch: 0,
                          break: 0,
                      },
                      optionalData: {},
                  },
            achievement,
            achievementRank: MaimaiDxNetAdapter.getAchievmentRank(score.score),
            dxRating: MaimaiDXRate.calculate(
                achievement,
                level,
                score.combo.includes("ap") ? `ALL PERFECT${achievement >= 101 ? "+" : ""}` : "CLEAR",
            ),
            dxScore: score.dxScore,
            combo: (() => {
                switch (score.combo) {
                    case "fc":
                        return ComboLamp.FULL_COMBO;
                    case "fcp":
                        return ComboLamp.FULL_COMBO_PLUS;
                    case "ap":
                        return ComboLamp.ALL_PERFECT;
                    case "app":
                        return ComboLamp.ALL_PERFECT_PLUS;
                    default:
                        return ComboLamp.NONE;
                }
            })(),
            sync: (() => {
                switch (score.sync) {
                    case "sync":
                        return SyncLamp.SYNC_PLAY;
                    case "fs":
                        return SyncLamp.FULL_SYNC;
                    case "fsp":
                        return SyncLamp.FULL_SYNC_PLUS;
                    case "fdx":
                        return SyncLamp.FULL_SYNC_DX;
                    case "fdxp":
                        return SyncLamp.FULL_SYNC_DX_PLUS;
                    default:
                        return SyncLamp.NONE;
                }
            })(),
        };
    }
}
