use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{commit, delegate, ephemeral};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::{commit_accounts, commit_and_undelegate_accounts};

declare_id!("PK9RAdP4YnPxoFgKHwf1bjio4bf8uhvLGeH8q7HarRE");

pub const LIVE_ARENA_SEED: &[u8] = b"live_arena";
pub const INPLAY_PREDICTION_SEED: &[u8] = b"inplay";

pub const STATUS_OPEN: u8 = 0;
pub const STATUS_LIVE_ER: u8 = 1;
pub const STATUS_SETTLED: u8 = 2;

pub const OUTCOME_WHITE: u8 = 0;
pub const OUTCOME_DRAW: u8 = 1;
pub const OUTCOME_BLACK: u8 = 2;
pub const OUTCOME_UNDECIDED: u8 = 255;

#[ephemeral]
#[program]
pub mod feras_er_arena {
    use super::*;

    /// Create the LiveArena PDA on Solana L1 before delegating it to MagicBlock ER.
    pub fn initialize_arena(
        ctx: Context<InitializeArena>,
        match_hash: [u8; 32],
    ) -> Result<()> {
        let arena = &mut ctx.accounts.live_arena;
        arena.match_hash = match_hash;
        arena.authority = ctx.accounts.authority.key();
        arena.status = STATUS_OPEN;
        arena.ply = 0;
        arena.last_move_uci = [0u8; 8];
        arena.eval_cp = 0;
        arena.move_hash = [0u8; 32];
        arena.white_pool_units = 0;
        arena.draw_pool_units = 0;
        arena.black_pool_units = 0;
        arena.prediction_count = 0;
        arena.winning_outcome = OUTCOME_UNDECIDED;
        arena.last_updated_ms = Clock::get()?.unix_timestamp.saturating_mul(1000);
        arena.bump = ctx.bumps.live_arena;
        Ok(())
    }

    /// Delegate the LiveArena PDA to a MagicBlock Ephemeral Rollup validator
    /// so every AI chess move and live in-play prediction executes in <50ms with 0 gas.
    pub fn delegate_arena(
        ctx: Context<DelegateArena>,
        match_hash: [u8; 32],
    ) -> Result<()> {
        let validator = ctx.remaining_accounts.first().map(|acc| acc.key());
        ctx.accounts.delegate_pda(
            &ctx.accounts.payer,
            &[LIVE_ARENA_SEED, &match_hash],
            DelegateConfig {
                validator,
                ..Default::default()
            },
        )?;
        Ok(())
    }

    /// Stream an AI chess move directly on-chain inside the Ephemeral Rollup.
    /// Runs at sub-50ms latency with zero gas on every ply.
    pub fn record_move(
        ctx: Context<RecordMove>,
        ply: u16,
        move_uci: [u8; 8],
        eval_cp: i32,
        move_hash: [u8; 32],
    ) -> Result<()> {
        let arena = &mut ctx.accounts.live_arena;
        require!(arena.status != STATUS_SETTLED, ArenaError::ArenaSettled);
        require!(ply >= arena.ply, ArenaError::StalePly);

        arena.status = STATUS_LIVE_ER;
        arena.ply = ply;
        arena.last_move_uci = move_uci;
        arena.eval_cp = eval_cp;
        arena.move_hash = move_hash;
        arena.last_updated_ms = Clock::get()?.unix_timestamp.saturating_mul(1000);
        Ok(())
    }

    /// Place a live in-play prediction inside the Ephemeral Rollup while the match is active.
    /// Captures the exact ply, live eval bar, and dynamic multiplier at entry.
    pub fn place_inplay_prediction(
        ctx: Context<PlaceInPlayPrediction>,
        outcome: u8,
        stake_units: u64,
        client_nonce: u64,
    ) -> Result<()> {
        require!(outcome <= OUTCOME_BLACK, ArenaError::InvalidOutcome);
        require!(stake_units > 0, ArenaError::ZeroStake);

        let arena = &mut ctx.accounts.live_arena;
        require!(arena.status != STATUS_SETTLED, ArenaError::ArenaSettled);

        match outcome {
            OUTCOME_WHITE => {
                arena.white_pool_units = arena
                    .white_pool_units
                    .checked_add(stake_units)
                    .ok_or(ArenaError::MathOverflow)?;
            }
            OUTCOME_DRAW => {
                arena.draw_pool_units = arena
                    .draw_pool_units
                    .checked_add(stake_units)
                    .ok_or(ArenaError::MathOverflow)?;
            }
            OUTCOME_BLACK => {
                arena.black_pool_units = arena
                    .black_pool_units
                    .checked_add(stake_units)
                    .ok_or(ArenaError::MathOverflow)?;
            }
            _ => return err!(ArenaError::InvalidOutcome),
        }

        arena.prediction_count = arena
            .prediction_count
            .checked_add(1)
            .ok_or(ArenaError::MathOverflow)?;

        // Compute dynamic live multiplier in basis points (10000 = 1.00x)
        let total_pool = arena
            .white_pool_units
            .saturating_add(arena.draw_pool_units)
            .saturating_add(arena.black_pool_units);
        let side_pool = match outcome {
            OUTCOME_WHITE => arena.white_pool_units,
            OUTCOME_DRAW => arena.draw_pool_units,
            _ => arena.black_pool_units,
        };
        let raw_bps = if side_pool > 0 {
            ((total_pool as u128) * 9800 / (side_pool as u128)) as u32
        } else {
            10000
        };
        let multiplier_bps = raw_bps.clamp(10500, 250000);

        let pred = &mut ctx.accounts.prediction;
        pred.live_arena = arena.key();
        pred.predictor = ctx.accounts.predictor.key();
        pred.outcome = outcome;
        pred.stake_units = stake_units;
        pred.placed_at_ply = arena.ply;
        pred.eval_at_entry_cp = arena.eval_cp;
        pred.multiplier_bps = multiplier_bps;
        pred.client_nonce = client_nonce;
        pred.settled = false;
        pred.bump = ctx.bumps.prediction;

        arena.last_updated_ms = Clock::get()?.unix_timestamp.saturating_mul(1000);
        Ok(())
    }

    /// Checkpoint current ER state back to Solana L1 mid-match without undelegating.
    pub fn commit_arena(ctx: Context<CommitArena>) -> Result<()> {
        commit_accounts(
            &ctx.accounts.payer,
            vec![&ctx.accounts.live_arena.to_account_info()],
            &ctx.accounts.magic_context,
            &ctx.accounts.magic_program,
        )?;
        Ok(())
    }

    /// Finalize the match outcome inside ER and atomically commit + undelegate
    /// the LiveArena PDA back to Solana L1.
    pub fn settle_and_undelegate(
        ctx: Context<CommitArena>,
        winning_outcome: u8,
    ) -> Result<()> {
        require!(winning_outcome <= OUTCOME_BLACK, ArenaError::InvalidOutcome);
        let arena = &mut ctx.accounts.live_arena;
        require!(arena.status != STATUS_SETTLED, ArenaError::ArenaSettled);

        arena.status = STATUS_SETTLED;
        arena.winning_outcome = winning_outcome;
        arena.last_updated_ms = Clock::get()?.unix_timestamp.saturating_mul(1000);
        arena.exit(&crate::ID)?;

        commit_and_undelegate_accounts(
            &ctx.accounts.payer,
            vec![&ctx.accounts.live_arena.to_account_info()],
            &ctx.accounts.magic_context,
            &ctx.accounts.magic_program,
        )?;
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(match_hash: [u8; 32])]
pub struct InitializeArena<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + LiveArena::INIT_SPACE,
        seeds = [LIVE_ARENA_SEED, &match_hash],
        bump
    )]
    pub live_arena: Account<'info, LiveArena>,
    #[account(mut)]
    pub authority: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[delegate]
#[derive(Accounts)]
#[instruction(match_hash: [u8; 32])]
pub struct DelegateArena<'info> {
    pub payer: Signer<'info>,
    /// CHECK: PDA checked by the MagicBlock delegation program
    #[account(mut, del, seeds = [LIVE_ARENA_SEED, &match_hash], bump)]
    pub pda: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct RecordMove<'info> {
    #[account(
        mut,
        seeds = [LIVE_ARENA_SEED, &live_arena.match_hash],
        bump = live_arena.bump,
        has_one = authority @ ArenaError::Unauthorized
    )]
    pub live_arena: Account<'info, LiveArena>,
    pub authority: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(outcome: u8, stake_units: u64, client_nonce: u64)]
pub struct PlaceInPlayPrediction<'info> {
    #[account(
        mut,
        seeds = [LIVE_ARENA_SEED, &live_arena.match_hash],
        bump = live_arena.bump
    )]
    pub live_arena: Account<'info, LiveArena>,
    #[account(
        init,
        payer = predictor,
        space = 8 + InPlayPrediction::INIT_SPACE,
        seeds = [
            INPLAY_PREDICTION_SEED,
            live_arena.key().as_ref(),
            predictor.key().as_ref(),
            &client_nonce.to_le_bytes()
        ],
        bump
    )]
    pub prediction: Account<'info, InPlayPrediction>,
    #[account(mut)]
    pub predictor: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[commit]
#[derive(Accounts)]
pub struct CommitArena<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(
        mut,
        seeds = [LIVE_ARENA_SEED, &live_arena.match_hash],
        bump = live_arena.bump,
        constraint = live_arena.authority == payer.key() @ ArenaError::Unauthorized
    )]
    pub live_arena: Account<'info, LiveArena>,
}

#[account]
#[derive(InitSpace)]
pub struct LiveArena {
    pub match_hash: [u8; 32],
    pub authority: Pubkey,
    pub status: u8,
    pub ply: u16,
    pub last_move_uci: [u8; 8],
    pub eval_cp: i32,
    pub move_hash: [u8; 32],
    pub white_pool_units: u64,
    pub draw_pool_units: u64,
    pub black_pool_units: u64,
    pub prediction_count: u32,
    pub winning_outcome: u8,
    pub last_updated_ms: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct InPlayPrediction {
    pub live_arena: Pubkey,
    pub predictor: Pubkey,
    pub outcome: u8,
    pub stake_units: u64,
    pub placed_at_ply: u16,
    pub eval_at_entry_cp: i32,
    pub multiplier_bps: u32,
    pub client_nonce: u64,
    pub settled: bool,
    pub bump: u8,
}

#[error_code]
pub enum ArenaError {
    #[msg("Unauthorized authority for this live arena")]
    Unauthorized,
    #[msg("Live arena is already settled")]
    ArenaSettled,
    #[msg("Move ply cannot move backward")]
    StalePly,
    #[msg("Outcome must be 0 (White), 1 (Draw), or 2 (Black)")]
    InvalidOutcome,
    #[msg("Prediction stake must be greater than zero")]
    ZeroStake,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}
