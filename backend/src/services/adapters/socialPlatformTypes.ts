import { ConnectedAccount } from '../connectedAccountsDb';
import { PublishDisclosure } from '../../utils/aiDisclosure';

export interface PostResult {
  success: boolean;
  message: string;
  postId?: string;
  postUrl?: string;
  /** Warning message for partial success scenarios (e.g., some images failed to upload) */
  warning?: string;
  /** Details of failed uploads when warning is present */
  failedUploads?: { url: string; error: string }[];
}

export interface PostMetric {
  share: string; // Post ID/URN
  likes?: number;
  comments?: number;
  shares?: number;
  impressions?: number;
  clicks?: number;
  engagement?: number;
  /** Error message if metrics failed to load for this post */
  error?: string;
}

/**
 * Detailed analytics for a specific post
 * Used by get_post_analytics tool
 */
export interface PostAnalytics {
  postId: string;
  likes: number;
  comments: number;
  shares: number;
  impressions: number;
  clicks?: number;           // May not be available on all platforms
  engagement?: number;       // Calculated or platform-provided
  /** ISO timestamp of when analytics were fetched */
  fetchedAt: string;
  /** Error message if analytics failed for this specific post */
  error?: string;
  /** Detailed errors for individual metrics that failed */
  metricErrors?: { metric: string; error: string; status?: number }[];
  /** Optional container for framework/platform-specific extra metrics */
  extendedMetrics?: Record<string, any>;
}

export interface AccountMetrics {
  followers: any[]; // Specific structure depends on platform
  pageViews: any[];
  followerGains?: Array<{
    timeRange?: { start: number; end: number };
    followerGains: { organicFollowerGain: number; paidFollowerGain: number };
  }>;
  [key: string]: any;
}

/**
 * ENG-827: a last-moment consent re-check, handed down from the tool dispatcher.
 *
 * Returns a refusal to abandon the publish, or null to proceed. Adapters must call it
 * IMMEDIATELY BEFORE the irreversible request — after any media upload, not before.
 * The dispatcher's own check happens before `createPost` is entered, and the work
 * inside it takes minutes for a YouTube video, so a revocation landing during the
 * upload would otherwise be noticed only once the post is already public.
 *
 * Optional throughout: an interactive session or a direct service call passes nothing
 * and every adapter proceeds exactly as before.
 */
export type AssertStillAuthorized = () => Promise<{ success: false; error: string } | null>;

export interface SocialPlatformAdapter {
  /**
   * Post content to the social platform
   * @param account - The connected account to post from
   * @param content - The content to post
   * @param mediaUrls - Optional media URLs to attach
   * @param userId - Optional user ID for token refresh capability
   * @param assertStillAuthorized - ENG-827 re-check, called just before the post is committed
   * @param disclosure - Per-post AI disclosure (YouTube: status.containsSyntheticMedia). Other adapters ignore it.
   */
  createPost(account: ConnectedAccount, content: string, mediaUrls?: string[], userId?: string, assertStillAuthorized?: AssertStillAuthorized, disclosure?: PublishDisclosure): Promise<PostResult>;

  /**
   * Create a comment on a post
   * @param account - The connected account to comment from
   * @param postUrn - URN of the post to comment on
   * @param commentText - The comment text
   * @param userId - Optional user ID for token refresh capability
   */
  createComment?(account: ConnectedAccount, postUrn: string, commentText: string, userId?: string, parentCommentUrn?: string, assertStillAuthorized?: AssertStillAuthorized): Promise<PostResult>;

  /**
   * Repost (reshare) an existing post
   * @param account - The connected account to repost from
   * @param originalPostUrn - URN of the post to reshare
   * @param commentary - Optional text to add alongside the repost
   * @param userId - Optional user ID for token refresh capability
   */
  createRepost?(account: ConnectedAccount, originalPostUrn: string, commentary?: string, userId?: string, assertStillAuthorized?: AssertStillAuthorized): Promise<PostResult>;

  /**
   * React to a post (like, praise, etc.)
   * @param account - The connected account to react from
   * @param postUrn - URN of the post to react to
   * @param reactionType - Type of reaction
   * @param userId - Optional user ID for token refresh capability
   */
  createReaction?(account: ConnectedAccount, postUrn: string, reactionType: string, userId?: string): Promise<PostResult>;

  /**
   * List posts from the account
   * @throws Error if not supported by account type
   */
  listPosts(account: ConnectedAccount, options?: { limit?: number; force_reload?: boolean }, userId?: string): Promise<any[]>;

  /**
   * Get metrics for specific posts
   */
  getPostMetrics(account: ConnectedAccount, postIds: string[], userId?: string): Promise<PostMetric[]>;

  /**
   * Get overall account metrics (followers, page views, etc.)
   * @throws Error if not supported by account type
   */
  getAccountMetrics(account: ConnectedAccount, userId?: string, startDate?: Date, endDate?: Date): Promise<AccountMetrics>;

  /**
   * Verify if the token is valid
   */
  verifyToken(account: ConnectedAccount): Promise<boolean>;

  /**
   * Get detailed analytics for specific posts
   * @param account - The connected account
   * @param postIds - Array of post IDs to fetch analytics for
   * @param userId - Optional user ID for token refresh
   */
  getPostAnalytics(account: ConnectedAccount, postIds: string[], userId?: string): Promise<PostAnalytics[]>;
}
