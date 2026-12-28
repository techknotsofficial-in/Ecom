export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.1"
  }
  public: {
    Tables: {
      categories: {
        Row: {
          created_at: string
          description: string | null
          display_order: number | null
          icon_name: string | null
          id: string
          image_url: string | null
          is_active: boolean | null
          name: string
          slug: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          display_order?: number | null
          icon_name?: string | null
          id?: string
          image_url?: string | null
          is_active?: boolean | null
          name: string
          slug: string
        }
        Update: {
          created_at?: string
          description?: string | null
          display_order?: number | null
          icon_name?: string | null
          id?: string
          image_url?: string | null
          is_active?: boolean | null
          name?: string
          slug?: string
        }
        Relationships: []
      }
      coupons: {
        Row: {
          code: string
          created_at: string
          description: string | null
          discount_type: string
          discount_value: number
          id: string
          is_active: boolean | null
          max_uses: number | null
          min_order_amount: number | null
          used_count: number | null
          valid_from: string | null
          valid_until: string | null
        }
        Insert: {
          code: string
          created_at?: string
          description?: string | null
          discount_type?: string
          discount_value: number
          id?: string
          is_active?: boolean | null
          max_uses?: number | null
          min_order_amount?: number | null
          used_count?: number | null
          valid_from?: string | null
          valid_until?: string | null
        }
        Update: {
          code?: string
          created_at?: string
          description?: string | null
          discount_type?: string
          discount_value?: number
          id?: string
          is_active?: boolean | null
          max_uses?: number | null
          min_order_amount?: number | null
          used_count?: number | null
          valid_from?: string | null
          valid_until?: string | null
        }
        Relationships: []
      }
      inventory_audit_log: {
        Row: {
          actor_email: string | null
          actor_id: string | null
          actor_name: string | null
          adjustment_type: string
          created_at: string
          delta: number
          id: string
          idempotency_key: string
          metadata: Json
          new_stock: number
          previous_stock: number
          product_id: string | null
          product_name: string
          product_slug: string
          reason: string
          request_payload: Json
        }
        Insert: {
          actor_email?: string | null
          actor_id?: string | null
          actor_name?: string | null
          adjustment_type: string
          created_at?: string
          delta: number
          id?: string
          idempotency_key: string
          metadata?: Json
          new_stock: number
          previous_stock: number
          product_id?: string | null
          product_name: string
          product_slug: string
          reason: string
          request_payload: Json
        }
        Update: {
          actor_email?: string | null
          actor_id?: string | null
          actor_name?: string | null
          adjustment_type?: string
          created_at?: string
          delta?: number
          id?: string
          idempotency_key?: string
          metadata?: Json
          new_stock?: number
          previous_stock?: number
          product_id?: string | null
          product_name?: string
          product_slug?: string
          reason?: string
          request_payload?: Json
        }
        Relationships: [
          {
            foreignKeyName: "inventory_audit_log_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      order_items: {
        Row: {
          id: string
          order_id: string
          price: number
          product_id: string | null
          product_image: string | null
          product_name: string
          quantity: number
          total: number
        }
        Insert: {
          id?: string
          order_id: string
          price: number
          product_id?: string | null
          product_image?: string | null
          product_name: string
          quantity: number
          total: number
        }
        Update: {
          id?: string
          order_id?: string
          price?: number
          product_id?: string | null
          product_image?: string | null
          product_name?: string
          quantity?: number
          total?: number
        }
        Relationships: [
          {
            foreignKeyName: "order_items_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      order_stock_movements: {
        Row: {
          actor_role: string
          actor_user_id: string | null
          created_at: string
          delta: number
          id: string
          movement_type: string
          new_stock: number
          order_id: string
          payment_attempt_id: string | null
          previous_stock: number
          product_id: string | null
          product_name: string
          product_slug: string
        }
        Insert: {
          actor_role: string
          actor_user_id?: string | null
          created_at?: string
          delta: number
          id?: string
          movement_type: string
          new_stock: number
          order_id: string
          payment_attempt_id?: string | null
          previous_stock: number
          product_id?: string | null
          product_name: string
          product_slug: string
        }
        Update: {
          actor_role?: string
          actor_user_id?: string | null
          created_at?: string
          delta?: number
          id?: string
          movement_type?: string
          new_stock?: number
          order_id?: string
          payment_attempt_id?: string | null
          previous_stock?: number
          product_id?: string | null
          product_name?: string
          product_slug?: string
        }
        Relationships: [
          {
            foreignKeyName: "order_stock_movements_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_stock_movements_payment_attempt_id_fkey"
            columns: ["payment_attempt_id"]
            isOneToOne: false
            referencedRelation: "payment_attempts"
            referencedColumns: ["id"]
          },
        ]
      }
      order_tracking: {
        Row: {
          created_at: string
          description: string | null
          id: string
          order_id: string
          status: string
          tracking_id: string | null
        }
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          order_id: string
          status: string
          tracking_id?: string | null
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          order_id?: string
          status?: string
          tracking_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "order_tracking_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      orders: {
        Row: {
          captured_at: string | null
          cod_collected_at: string | null
          cod_collected_by_actor_ref: string | null
          cod_collection_reference: string | null
          coupon_code: string | null
          created_at: string
          discount: number | null
          id: string
          idempotency_key: string | null
          notes: string | null
          order_number: string
          payment_state: string
          razorpay_order_id: string | null
          request_fingerprint: string | null
          review_reason: string | null
          shipping: number | null
          shipping_address: Json | null
          status: string
          subtotal: number
          total: number
          updated_at: string
          user_id: string | null
        }
        Insert: {
          captured_at?: string | null
          cod_collected_at?: string | null
          cod_collected_by_actor_ref?: string | null
          cod_collection_reference?: string | null
          coupon_code?: string | null
          created_at?: string
          discount?: number | null
          id?: string
          idempotency_key?: string | null
          notes?: string | null
          order_number: string
          payment_state?: string
          razorpay_order_id?: string | null
          request_fingerprint?: string | null
          review_reason?: string | null
          shipping?: number | null
          shipping_address?: Json | null
          status?: string
          subtotal: number
          total: number
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          captured_at?: string | null
          cod_collected_at?: string | null
          cod_collected_by_actor_ref?: string | null
          cod_collection_reference?: string | null
          coupon_code?: string | null
          created_at?: string
          discount?: number | null
          id?: string
          idempotency_key?: string | null
          notes?: string | null
          order_number?: string
          payment_state?: string
          razorpay_order_id?: string | null
          request_fingerprint?: string | null
          review_reason?: string | null
          shipping?: number | null
          shipping_address?: Json | null
          status?: string
          subtotal?: number
          total?: number
          updated_at?: string
          user_id?: string | null
        }
        Relationships: []
      }
      payment_admin_audit_log: {
        Row: {
          action: string
          actor_role: string
          actor_user_id: string | null
          created_at: string
          id: string
          new_state: Json | null
          order_id: string | null
          payment_attempt_id: string | null
          previous_state: Json | null
          reason: string
          refund_id: string | null
        }
        Insert: {
          action: string
          actor_role: string
          actor_user_id?: string | null
          created_at?: string
          id?: string
          new_state?: Json | null
          order_id?: string | null
          payment_attempt_id?: string | null
          previous_state?: Json | null
          reason: string
          refund_id?: string | null
        }
        Update: {
          action?: string
          actor_role?: string
          actor_user_id?: string | null
          created_at?: string
          id?: string
          new_state?: Json | null
          order_id?: string | null
          payment_attempt_id?: string | null
          previous_state?: Json | null
          reason?: string
          refund_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "payment_admin_audit_log_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_admin_audit_log_payment_attempt_id_fkey"
            columns: ["payment_attempt_id"]
            isOneToOne: false
            referencedRelation: "payment_attempts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_admin_audit_log_refund_id_fkey"
            columns: ["refund_id"]
            isOneToOne: false
            referencedRelation: "payment_refunds"
            referencedColumns: ["id"]
          },
        ]
      }
      payment_attempts: {
        Row: {
          actual_amount_paise: number | null
          actual_currency: string | null
          checkout_signature_verified_at: string | null
          created_at: string
          expected_amount_paise: number
          expected_currency: string
          fulfilled_payment_id: string | null
          fulfillment_retry_count: number
          gateway_captured_at: string | null
          gateway_snapshot: Json | null
          id: string
          is_amount_mismatch: boolean
          is_currency_mismatch: boolean
          is_duplicate_capture: boolean
          is_historical_backfill: boolean
          is_late_capture: boolean
          is_primary_capture: boolean
          last_error_code: string | null
          last_error_summary: string | null
          method: string | null
          next_fulfillment_retry_at: string | null
          order_id: string
          provider: string
          provider_status: string | null
          provider_verified_at: string | null
          razorpay_order_id: string | null
          razorpay_payment_id: string | null
          review_reason: string | null
          status: string
          updated_at: string
          verification_method: string | null
          verification_source: string | null
          webhook_signature_verified_at: string | null
        }
        Insert: {
          actual_amount_paise?: number | null
          actual_currency?: string | null
          checkout_signature_verified_at?: string | null
          created_at?: string
          expected_amount_paise: number
          expected_currency?: string
          fulfilled_payment_id?: string | null
          fulfillment_retry_count?: number
          gateway_captured_at?: string | null
          gateway_snapshot?: Json | null
          id?: string
          is_amount_mismatch?: boolean
          is_currency_mismatch?: boolean
          is_duplicate_capture?: boolean
          is_historical_backfill?: boolean
          is_late_capture?: boolean
          is_primary_capture?: boolean
          last_error_code?: string | null
          last_error_summary?: string | null
          method?: string | null
          next_fulfillment_retry_at?: string | null
          order_id: string
          provider: string
          provider_status?: string | null
          provider_verified_at?: string | null
          razorpay_order_id?: string | null
          razorpay_payment_id?: string | null
          review_reason?: string | null
          status: string
          updated_at?: string
          verification_method?: string | null
          verification_source?: string | null
          webhook_signature_verified_at?: string | null
        }
        Update: {
          actual_amount_paise?: number | null
          actual_currency?: string | null
          checkout_signature_verified_at?: string | null
          created_at?: string
          expected_amount_paise?: number
          expected_currency?: string
          fulfilled_payment_id?: string | null
          fulfillment_retry_count?: number
          gateway_captured_at?: string | null
          gateway_snapshot?: Json | null
          id?: string
          is_amount_mismatch?: boolean
          is_currency_mismatch?: boolean
          is_duplicate_capture?: boolean
          is_historical_backfill?: boolean
          is_late_capture?: boolean
          is_primary_capture?: boolean
          last_error_code?: string | null
          last_error_summary?: string | null
          method?: string | null
          next_fulfillment_retry_at?: string | null
          order_id?: string
          provider?: string
          provider_status?: string | null
          provider_verified_at?: string | null
          razorpay_order_id?: string | null
          razorpay_payment_id?: string | null
          review_reason?: string | null
          status?: string
          updated_at?: string
          verification_method?: string | null
          verification_source?: string | null
          webhook_signature_verified_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "payment_attempts_fulfilled_payment_id_fkey"
            columns: ["fulfilled_payment_id"]
            isOneToOne: true
            referencedRelation: "payments"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_attempts_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      payment_refunds: {
        Row: {
          amount_paise: number
          approved_at: string | null
          approved_by_actor_ref: string | null
          approved_by_role: string | null
          approved_by_user_id: string | null
          cancellation_reason: string | null
          cancelled_at: string | null
          cancelled_by_user_id: string | null
          completed_at: string | null
          created_at: string
          currency: string
          id: string
          idempotency_key: string
          initiation_payload_hash: string | null
          initiation_started_at: string | null
          last_error_code: string | null
          last_error_summary: string | null
          last_reconciled_at: string | null
          order_id: string
          payment_attempt_id: string
          razorpay_payment_id: string
          razorpay_refund_id: string | null
          reason: string
          receipt: string
          reconciliation_completeness: string | null
          reconciliation_notes: string | null
          requested_by_user_id: string | null
          status: string
          updated_at: string
        }
        Insert: {
          amount_paise: number
          approved_at?: string | null
          approved_by_actor_ref?: string | null
          approved_by_role?: string | null
          approved_by_user_id?: string | null
          cancellation_reason?: string | null
          cancelled_at?: string | null
          cancelled_by_user_id?: string | null
          completed_at?: string | null
          created_at?: string
          currency: string
          id?: string
          idempotency_key: string
          initiation_payload_hash?: string | null
          initiation_started_at?: string | null
          last_error_code?: string | null
          last_error_summary?: string | null
          last_reconciled_at?: string | null
          order_id: string
          payment_attempt_id: string
          razorpay_payment_id: string
          razorpay_refund_id?: string | null
          reason: string
          receipt: string
          reconciliation_completeness?: string | null
          reconciliation_notes?: string | null
          requested_by_user_id?: string | null
          status?: string
          updated_at?: string
        }
        Update: {
          amount_paise?: number
          approved_at?: string | null
          approved_by_actor_ref?: string | null
          approved_by_role?: string | null
          approved_by_user_id?: string | null
          cancellation_reason?: string | null
          cancelled_at?: string | null
          cancelled_by_user_id?: string | null
          completed_at?: string | null
          created_at?: string
          currency?: string
          id?: string
          idempotency_key?: string
          initiation_payload_hash?: string | null
          initiation_started_at?: string | null
          last_error_code?: string | null
          last_error_summary?: string | null
          last_reconciled_at?: string | null
          order_id?: string
          payment_attempt_id?: string
          razorpay_payment_id?: string
          razorpay_refund_id?: string | null
          reason?: string
          receipt?: string
          reconciliation_completeness?: string | null
          reconciliation_notes?: string | null
          requested_by_user_id?: string | null
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "payment_refunds_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payment_refunds_payment_attempt_id_fkey"
            columns: ["payment_attempt_id"]
            isOneToOne: false
            referencedRelation: "payment_attempts"
            referencedColumns: ["id"]
          },
        ]
      }
      payments: {
        Row: {
          amount: number
          created_at: string
          gateway_response: Json | null
          id: string
          method: string
          order_id: string
          status: string
          transaction_id: string | null
        }
        Insert: {
          amount: number
          created_at?: string
          gateway_response?: Json | null
          id?: string
          method: string
          order_id: string
          status?: string
          transaction_id?: string | null
        }
        Update: {
          amount?: number
          created_at?: string
          gateway_response?: Json | null
          id?: string
          method?: string
          order_id?: string
          status?: string
          transaction_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "payments_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      products: {
        Row: {
          badge: string | null
          category_id: string | null
          created_at: string
          description: string | null
          id: string
          image_url: string | null
          images: string[] | null
          is_active: boolean | null
          is_featured: boolean | null
          name: string
          original_price: number | null
          price: number
          rating: number | null
          reviews_count: number | null
          slug: string
          specifications: Json | null
          stock: number
          updated_at: string
        }
        Insert: {
          badge?: string | null
          category_id?: string | null
          created_at?: string
          description?: string | null
          id?: string
          image_url?: string | null
          images?: string[] | null
          is_active?: boolean | null
          is_featured?: boolean | null
          name: string
          original_price?: number | null
          price: number
          rating?: number | null
          reviews_count?: number | null
          slug: string
          specifications?: Json | null
          stock?: number
          updated_at?: string
        }
        Update: {
          badge?: string | null
          category_id?: string | null
          created_at?: string
          description?: string | null
          id?: string
          image_url?: string | null
          images?: string[] | null
          is_active?: boolean | null
          is_featured?: boolean | null
          name?: string
          original_price?: number | null
          price?: number
          rating?: number | null
          reviews_count?: number | null
          slug?: string
          specifications?: Json | null
          stock?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "products_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
        ]
      }
      provider_reconciliation_runs: {
        Row: {
          actor_role: string
          actor_user_id: string | null
          completeness: string
          created_at: string
          has_active_or_processed_refund: boolean
          id: string
          items_seen: number
          last_page_count: number
          matched_refund_summary: Json
          order_id: string
          page_size: number
          pages_fetched: number
          payment_attempt_id: string
          provider_fetched_at: string
          razorpay_payment_id: string
          scan_type: string
          target_refund_id: string | null
        }
        Insert: {
          actor_role: string
          actor_user_id?: string | null
          completeness: string
          created_at?: string
          has_active_or_processed_refund: boolean
          id?: string
          items_seen: number
          last_page_count: number
          matched_refund_summary?: Json
          order_id: string
          page_size: number
          pages_fetched: number
          payment_attempt_id: string
          provider_fetched_at: string
          razorpay_payment_id: string
          scan_type: string
          target_refund_id?: string | null
        }
        Update: {
          actor_role?: string
          actor_user_id?: string | null
          completeness?: string
          created_at?: string
          has_active_or_processed_refund?: boolean
          id?: string
          items_seen?: number
          last_page_count?: number
          matched_refund_summary?: Json
          order_id?: string
          page_size?: number
          pages_fetched?: number
          payment_attempt_id?: string
          provider_fetched_at?: string
          razorpay_payment_id?: string
          scan_type?: string
          target_refund_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "provider_reconciliation_runs_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "provider_reconciliation_runs_payment_attempt_id_fkey"
            columns: ["payment_attempt_id"]
            isOneToOne: false
            referencedRelation: "payment_attempts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "provider_reconciliation_runs_target_refund_id_fkey"
            columns: ["target_refund_id"]
            isOneToOne: false
            referencedRelation: "payment_refunds"
            referencedColumns: ["id"]
          },
        ]
      }
      profiles: {
        Row: {
          address: string | null
          avatar_url: string | null
          city: string | null
          created_at: string
          full_name: string | null
          id: string
          phone: string | null
          pincode: string | null
          state: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          address?: string | null
          avatar_url?: string | null
          city?: string | null
          created_at?: string
          full_name?: string | null
          id?: string
          phone?: string | null
          pincode?: string | null
          state?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          address?: string | null
          avatar_url?: string | null
          city?: string | null
          created_at?: string
          full_name?: string | null
          id?: string
          phone?: string | null
          pincode?: string | null
          state?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      user_roles: {
        Row: {
          id: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Insert: {
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Update: {
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id?: string
        }
        Relationships: []
      }
      webhook_events: {
        Row: {
          attempt_count: number
          claim_token: string | null
          claimed_at: string | null
          domain_outcome: string | null
          event_id: string
          event_type: string
          id: string
          last_error: string | null
          next_retry_at: string | null
          payload_sha256: string
          payload_summary: Json | null
          processed_at: string | null
          provider: string
          razorpay_order_id: string | null
          razorpay_payment_id: string | null
          razorpay_refund_id: string | null
          received_at: string
          status: string
        }
        Insert: {
          attempt_count?: number
          claim_token?: string | null
          claimed_at?: string | null
          domain_outcome?: string | null
          event_id: string
          event_type: string
          id?: string
          last_error?: string | null
          next_retry_at?: string | null
          payload_sha256: string
          payload_summary?: Json | null
          processed_at?: string | null
          provider?: string
          razorpay_order_id?: string | null
          razorpay_payment_id?: string | null
          razorpay_refund_id?: string | null
          received_at?: string
          status?: string
        }
        Update: {
          attempt_count?: number
          claim_token?: string | null
          claimed_at?: string | null
          domain_outcome?: string | null
          event_id?: string
          event_type?: string
          id?: string
          last_error?: string | null
          next_retry_at?: string | null
          payload_sha256?: string
          payload_summary?: Json | null
          processed_at?: string | null
          provider?: string
          razorpay_order_id?: string | null
          razorpay_payment_id?: string | null
          razorpay_refund_id?: string | null
          received_at?: string
          status?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      adjust_product_stock: {
        Args: {
          p_adjustment_type: string
          p_expected_stock: number | null
          p_idempotency_key: string
          p_product_id: string
          p_quantity: number
          p_reason: string
        }
        Returns: Json
      }
      admin_approve_refund: {
        Args: {
          p_actor_user_id: string
          p_notes?: string | null
          p_refund_id: string
        }
        Returns: Json
      }
      admin_cancel_refund: {
        Args: {
          p_actor_user_id: string
          p_cancellation_reason: string
          p_notes: string
          p_refund_id: string
        }
        Returns: Json
      }
      admin_request_refund: {
        Args: {
          p_actor_user_id: string
          p_attempt_id: string
          p_idempotency_key: string
          p_notes: string
          p_order_id: string
          p_reason: string
          p_receipt: string
        }
        Returns: Json
      }
      admin_resolve_manual_review: {
        Args: {
          p_actor_user_id: string
          p_attempt_id: string
          p_order_id: string
          p_resolution_note: string
        }
        Returns: Json
      }
      admin_transition_order_status: {
        Args: {
          p_actor_user_id: string
          p_cod_cash_collected?: boolean
          p_description?: string | null
          p_order_id: string
          p_restock_items?: boolean | null
          p_target_status: string
          p_tracking_id?: string | null
        }
        Returns: Json
      }
      attach_razorpay_order: {
        Args: {
          p_attempt_id: string
          p_error_code?: string | null
          p_error_summary?: string | null
          p_order_id: string
          p_outcome: string
          p_razorpay_order_id?: string | null
        }
        Returns: Json
      }
      claim_refund_initiation: {
        Args: {
          p_actor_user_id: string
          p_initiation_payload_hash: string
          p_refund_id: string
        }
        Returns: Json
      }
      claim_webhook_event: {
        Args: {
          p_event_id: string
          p_event_type: string
          p_lease_seconds?: number
          p_payload_sha256: string
          p_payload_summary?: Json | null
          p_provider: string
          p_razorpay_order_id?: string | null
          p_razorpay_payment_id?: string | null
          p_razorpay_refund_id?: string | null
        }
        Returns: Json
      }
      create_order_draft_idempotent: {
        Args: {
          p_coupon_code?: string | null
          p_idempotency_key: string
          p_items: Json
          p_notes?: string | null
          p_payment_provider: string
          p_request_fingerprint: string
          p_shipping_address: Json
          p_user_id: string
        }
        Returns: Json
      }
      finalize_webhook_event: {
        Args: {
          p_claim_token: string
          p_domain_outcome?: string | null
          p_last_error?: string | null
          p_next_retry_at?: string | null
          p_status: string
          p_webhook_id: string
        }
        Returns: Json
      }
      fulfill_captured_order: {
        Args: {
          p_actor_user_id?: string | null
          p_attempt_id: string
          p_order_id: string
        }
        Returns: Json
      }
      has_role: {
        Args: {
          _role: Database["public"]["Enums"]["app_role"]
          _user_id: string
        }
        Returns: boolean
      }
      manage_user_role: {
        Args: {
          p_target_user_id: string
          p_role: Database["public"]["Enums"]["app_role"]
          p_action: string
        }
        Returns: Json
      }
      place_cod_order_idempotent: {
        Args: {
          p_coupon_code?: string | null
          p_idempotency_key: string
          p_items: Json
          p_notes?: string | null
          p_request_fingerprint: string
          p_shipping_address: Json
          p_user_id: string
        }
        Returns: Json
      }
      reconcile_legacy_fulfilled_payment: {
        Args: {
          p_actual_amount_paise: number
          p_actual_currency: string
          p_gateway_captured_at?: string | null
          p_gateway_snapshot?: Json | null
          p_method: string
          p_order_id: string
          p_provider_status: string
          p_provider_verified_at: string
          p_razorpay_order_id: string
          p_razorpay_payment_id: string
          p_receipt_matched: boolean
          p_verification_method?: string
          p_verification_source?: string
        }
        Returns: Json
      }
      record_cod_cash_collected: {
        Args: {
          p_actor_user_id: string
          p_collection_reference?: string | null
          p_notes?: string | null
          p_order_id: string
        }
        Returns: Json
      }
      record_fulfillment_transient_error: {
        Args: {
          p_attempt_id: string
          p_error_code: string
          p_error_summary: string
          p_max_retries?: number
          p_order_id: string
          p_retry_after_seconds?: number
        }
        Returns: Json
      }
      record_payment_capture: {
        Args: {
          p_actual_amount_paise: number
          p_actual_currency: string
          p_checkout_signature_verified_at?: string | null
          p_gateway_captured_at?: string | null
          p_gateway_snapshot?: Json | null
          p_method: string
          p_order_id: string
          p_provider_status: string
          p_provider_verified_at: string
          p_razorpay_order_id: string
          p_razorpay_payment_id: string
          p_receipt_matched?: boolean
          p_verification_method: string
          p_verification_source: string
          p_webhook_signature_verified_at?: string | null
        }
        Returns: Json
      }
      record_provider_reconciliation_run: {
        Args: {
          p_actor_user_id?: string | null
          p_completeness: string
          p_items_seen: number
          p_last_page_count: number
          p_matched_refund_summary: Json
          p_order_id: string
          p_page_size: number
          p_pages_fetched: number
          p_payment_attempt_id: string
          p_provider_fetched_at: string
          p_razorpay_payment_id: string
          p_scan_type: string
          p_target_refund_id: string | null
        }
        Returns: Json
      }
      record_refund_outcome: {
        Args: {
          p_actor_user_id?: string | null
          p_error_code?: string | null
          p_error_summary?: string | null
          p_outcome: string
          p_reconciliation_notes?: string | null
          p_reconciliation_run_id?: string | null
          p_razorpay_refund_id?: string | null
          p_refund_id: string
        }
        Returns: Json
      }
      recover_failed_refund_and_fulfill: {
        Args: {
          p_actor_user_id: string
          p_attempt_id: string
          p_failed_refund_id: string
          p_order_id: string
          p_reason: string
          p_reconciliation_run_id: string
        }
        Returns: Json
      }
    }
    Enums: {
      app_role: "admin" | "user" | "super_admin"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      app_role: ["admin", "user", "super_admin"],
    },
  },
} as const
