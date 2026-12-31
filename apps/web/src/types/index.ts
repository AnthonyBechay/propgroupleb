import type { PaymentPlan } from '@/lib/payment-plans';
// Core Types for PropGroup Application
// Lebanon real estate platform

// ============================================
// ENUMS
// ============================================

export enum Country {
  LEBANON = 'LEBANON',
}

export enum PropertyStatus {
  OFF_PLAN = 'OFF_PLAN',
  NEW_BUILD = 'NEW_BUILD',
  RESALE = 'RESALE',
}

export enum PropertyVisibility {
  PUBLIC = 'PUBLIC',
  ELITE_ONLY = 'ELITE_ONLY',
  HIDDEN = 'HIDDEN',
}

export enum FurnishingStatus {
  UNFURNISHED = 'UNFURNISHED',
  SEMI_FURNISHED = 'SEMI_FURNISHED',
  FULLY_FURNISHED = 'FULLY_FURNISHED',
}

export enum OwnershipType {
  FREEHOLD = 'FREEHOLD',
  LEASEHOLD = 'LEASEHOLD',
}

export enum InvestmentGoal {
  HIGH_ROI = 'HIGH_ROI',
  CAPITAL_GROWTH = 'CAPITAL_GROWTH',
  PASSIVE_INCOME = 'PASSIVE_INCOME',
  LIFESTYLE = 'LIFESTYLE',
}

export enum Role {
  USER = 'USER',
  AGENT = 'AGENT',
  /** Runs the CRM; the office's commission figures stay hidden from them. */
  CRM_MANAGER = 'CRM_MANAGER',
  ADMIN = 'ADMIN',
  SUPER_ADMIN = 'SUPER_ADMIN',
}

export enum MembershipTier {
  FREE = 'FREE',
  ELITE = 'ELITE',
  PREMIUM = 'PREMIUM',
}

export enum ReviewStatus {
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

export enum NotificationType {
  PROPERTY_UPDATE = 'PROPERTY_UPDATE',
  NEW_MATCHING_PROPERTY = 'NEW_MATCHING_PROPERTY',
  INQUIRY_RESPONSE = 'INQUIRY_RESPONSE',
  PORTFOLIO_ALERT = 'PORTFOLIO_ALERT',
  SYSTEM = 'SYSTEM',
}

export enum NotificationPriority {
  LOW = 'LOW',
  NORMAL = 'NORMAL',
  HIGH = 'HIGH',
  URGENT = 'URGENT',
}

// ============================================
// BUILDING / UNIT ENUMS
// ============================================

export enum BuildingKind {
  STANDALONE = 'STANDALONE',
  PROJECT = 'PROJECT',
  COMMUNITY = 'COMMUNITY',
  MIXED_USE = 'MIXED_USE',
}

export enum UnitKind {
  APARTMENT = 'APARTMENT',
  SHOP = 'SHOP',
  OFFICE = 'OFFICE',
  STUDIO = 'STUDIO',
  PENTHOUSE = 'PENTHOUSE',
  DUPLEX = 'DUPLEX',
  VILLA = 'VILLA',
  LAND_PARCEL = 'LAND_PARCEL',
  STORAGE = 'STORAGE',
  PARKING = 'PARKING',
}

export enum UnitLifecycle {
  DRAFT = 'DRAFT',
  FOR_SALE = 'FOR_SALE',
  RESERVED = 'RESERVED',
  SOLD = 'SOLD',
  OWNER_OCCUPIED = 'OWNER_OCCUPIED',
  FOR_RENT = 'FOR_RENT',
  RENTED = 'RENTED',
  VACANT = 'VACANT',
  OFF_MARKET = 'OFF_MARKET',
}

export enum UnitOwnership {
  PLATFORM_SOLD = 'PLATFORM_SOLD',
  EXTERNAL = 'EXTERNAL',
}

export enum ListingIntent {
  FOR_SALE = 'FOR_SALE',
  FOR_RENT = 'FOR_RENT',
}

export enum ListingStatus {
  DRAFT = 'DRAFT',
  ACTIVE = 'ACTIVE',
  UNDER_OFFER = 'UNDER_OFFER',
  CLOSED = 'CLOSED',
  ARCHIVED = 'ARCHIVED',
}

export enum Currency {
  USD = 'USD',
  LBP = 'LBP',
}

export enum RentPeriod {
  MONTHLY = 'MONTHLY',
  QUARTERLY = 'QUARTERLY',
  ANNUALLY = 'ANNUALLY',
}

// ============================================
// USER TYPES
// ============================================

export interface User {
  id: string;
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  country?: string | null;
  role: Role;
  membershipTier: MembershipTier;
  membershipStartDate?: Date | null;
  membershipEndDate?: Date | null;
  investmentGoals: InvestmentGoal[];
  isActive: boolean;
  emailVerifiedAt?: Date | null;
  bannedAt?: Date | null;
  bannedBy?: string | null;
  bannedReason?: string | null;
  lastLoginAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;

  // Agent specific fields
  agentLicenseNumber?: string | null;
  agentCompany?: string | null;
  agentBio?: string | null;
  agentCommissionRate?: number | null;
}

export interface UserWithCounts extends User {
  _count: {
    favoriteProperties: number;
    propertyInquiries: number;
    ownedProperties: number;
  };
}

// ============================================
// BUILDING / UNIT TYPES
// ============================================

export interface BuildingInvestmentData {
  id: string;
  buildingId: string;
  expectedROI?: number | null;
  rentalYield?: number | null;
  capitalGrowth?: number | null;
  annualAppreciation?: number | null;
  minInvestment?: number | null;
  maxInvestment?: number | null;
  downPaymentPercentage?: number | null;
  paymentPlan?: string | null;
  installmentYears?: number | null;
  completionDate?: Date | null;
  handoverDate?: Date | null;
  expectedRentalStart?: Date | null;
  averageRentPerMonth?: number | null;
  mortgageAvailable: boolean;
  serviceFee?: number | null;
  propertyTax?: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Developer {
  id: string;
  name: string;
  description?: string | null;
  logo?: string | null;
  website?: string | null;
  country?: Country | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface LocationGuide {
  id: string;
  title: string;
  content: string;
  country: Country;
  imageUrl?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface UnitOption {
  id: string;
  unitId: string;
  name: string;
  description?: string | null;
  // Current schema fields (Turnkey / White-frame style options):
  pricePerSqm?: number | null;
  currency?: Currency | null;
  initialPayment?: number | null;
  paymentPlanDetails?: Record<string, unknown> | null;
  // Legacy fields kept optional for backward compatibility:
  images?: string[];
  askingPrice?: number | null;
  askingCurrency?: Currency | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface Unit {
  id: string;
  /** Reference code derived from the property, e.g. "PG-1042-2". */
  ref?: string | null;
  buildingId: string;
  kind: UnitKind;
  name?: string | null;
  unitNumber?: string | null;
  bedrooms?: number | null;
  bathrooms?: number | null;
  /** The whole unit, balcony included: what the price is charged on. */
  areaSqm?: number | null;
  livingAreaSqm?: number | null;
  balconyAreaSqm?: number | null;
  floor?: number | null;
  lifecycle: UnitLifecycle;
  ownershipSource?: UnitOwnership | null;
  askingPrice?: number | null;
  askingCurrency?: Currency | null;
  rentAmount?: number | null;
  rentCurrency?: Currency | null;
  rentPeriod?: RentPeriod | null;
  images: string[];
  features: string[];
  views: string[];
  options?: UnitOption[];
  building?: Building;
  createdAt: Date;
  updatedAt: Date;
}

export interface Building {
  id: string;
  /** Human-friendly reference code, e.g. "PG-1042". */
  ref?: string | null;
  kind: BuildingKind;
  title: string;
  description?: string | null;
  shortDescription?: string | null;
  metaTitle?: string | null;
  metaDescription?: string | null;
  mohafazat?: string | null;
  caza?: string | null;
  city?: string | null;
  neighborhood?: string | null;
  address?: string | null;
  distanceToSea?: number | null;
  latitude?: number | null;
  longitude?: number | null;
  images: string[];
  videoUrl?: string | null;
  youtubeUrls: string[];
  virtualTourUrl?: string | null;
  status: PropertyStatus;
  visibility: PropertyVisibility;
  featured: boolean;
  slug?: string | null;
  builtYear?: number | null;
  totalFloors?: number | null;
  parkingSpaces?: number | null;
  highlightedFeatures?: string[] | null;
  paymentPlans?: PaymentPlan[] | null;
  /** Outside Lebanon: one optional parking space, in USD. */
  parkingPrice?: number | string | null;
  hasGenerator: boolean;
  hasElevator: boolean;
  hasPool: boolean;
  hasGym: boolean;
  hasSecurity: boolean;
  hasConcierge: boolean;
  hasSolarPower: boolean;
  hasRooftop: boolean;
  hasCentralAC?: boolean;
  availableFrom?: string | null;
  reservedUntil?: string | null;
  soldAt?: string | null;
  hasGarden: boolean;
  investmentData?: BuildingInvestmentData | null;
  developer?: Developer | null;
  agent?: Partial<User> | null;
  units?: Unit[];
  tags?: BuildingTagWithTag[];
  amenities?: BuildingAmenity[];
  _count?: {
    favorites: number;
    inquiries: number;
    units: number;
  };
  createdAt: Date;
  updatedAt: Date;
}

export interface BuildingAmenity {
  id: string;
  buildingId: string;
  name: string;
  category?: string | null;
  description?: string | null;
  icon?: string | null;
  createdAt: Date;
}

export interface Tag {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  category?: string | null;
  color?: string | null;
  icon?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface BuildingTag {
  buildingId: string;
  tagId: string;
  assignedAt: Date;
}

export interface BuildingTagWithTag extends BuildingTag {
  tag: Tag;
}

// ============================================
// LISTING TYPES
// ============================================

export interface Listing {
  id: string;
  subjectType: 'BUILDING' | 'UNIT';
  buildingId?: string | null;
  unitId?: string | null;
  intent: ListingIntent;
  status: ListingStatus;
  price: number;
  currency: Currency;
  rentPeriod?: RentPeriod | null;
  negotiable?: boolean | null;
  slug: string;
  headline?: string | null;
  description?: string | null;
  highlights: string[];
  publishedAt?: Date | null;
  building?: Building | null;
  unit?: Unit | null;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================
// INTERACTION TYPES
// ============================================

export interface FavoriteProperty {
  id: string;
  userId: string;
  propertyId: string;
  createdAt: Date;
}

export interface PropertyInquiry {
  id: string;
  propertyId?: string | null;
  buildingId?: string | null;
  listingId?: string | null;
  userId?: string | null;
  name: string;
  email: string;
  phone?: string | null;
  message?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================
// NOTIFICATION TYPES
// ============================================

export interface Notification {
  id: string;
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  link?: string | null;
  actionLabel?: string | null;
  actionUrl?: string | null;
  isRead: boolean;
  readAt?: Date | null;
  relatedEntityType?: string | null;
  relatedEntityId?: string | null;
  priority: NotificationPriority;
  createdAt: Date;
}

// ============================================
// ADMIN TYPES
// ============================================

export interface AdminAuditLog {
  id: string;
  adminId: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  details?: any | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: Date;
}

export interface AdminAuditLogWithAdmin extends AdminAuditLog {
  admin: Partial<User>;
}

export interface MembershipBenefit {
  id: string;
  tier: MembershipTier;
  name: string;
  description?: string | null;
  icon?: string | null;
  sortOrder: number;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================
// API RESPONSE TYPES
// ============================================

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  message?: string;
  error?: string;
  details?: any;
}

export interface PaginatedResponse<T> {
  success: boolean;
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    pages: number;
  };
}

// ============================================
// FORM TYPES
// ============================================

export interface RegisterFormData {
  email: string;
  password: string;
  confirmPassword?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  country?: string;
  investmentGoals?: InvestmentGoal[];
}

export interface LoginFormData {
  email: string;
  password: string;
}

export interface InquiryFormData {
  buildingId?: string;
  listingId?: string;
  name: string;
  email: string;
  phone?: string;
  message?: string;
}

export interface PortfolioFormData {
  customName: string;
  purchasePrice: number;
  purchaseDate: string | Date;
  initialMortgage?: number;
  currentRent?: number;
  notes?: string;
  propertyId?: string;
}

// ============================================
// SEARCH PARAM TYPES
// ============================================

export interface BuildingSearchParams {
  page?: number;
  limit?: number;
  kind?: BuildingKind | string;
  mohafazat?: string;
  caza?: string;
  city?: string;
  status?: PropertyStatus | string;
  visibility?: PropertyVisibility | string;
  featured?: boolean;
  search?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface ListingSearchParams {
  page?: number;
  limit?: number;
  intent?: ListingIntent | string;
  status?: ListingStatus | string;
  unitKind?: UnitKind | string;
  buildingKind?: BuildingKind | string;
  mohafazat?: string;
  caza?: string;
  city?: string;
  minPrice?: number;
  maxPrice?: number;
  currency?: Currency | string;
  minBedrooms?: number;
  maxBedrooms?: number;
  minArea?: number;
  maxArea?: number;
  search?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

// ============================================
// DASHBOARD / STATS TYPES
// ============================================

export interface AdminDashboardStats {
  overview: {
    totalUsers: number;
    totalProperties: number;
    totalInquiries: number;
    totalFavorites: number;
  };
  recent: {
    users: Partial<User>[];
    inquiries: PropertyInquiry[];
  };
  statistics: {
    usersByRole: { role: Role; _count: { role: number } }[];
  };
}

// ============================================
// NEWSLETTER TYPES
// ============================================

export interface NewsletterSubscription {
  id: string;
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  isActive: boolean;
  preferences?: any | null;
  subscribedAt: Date;
  unsubscribedAt?: Date | null;
}

export interface ExchangeRate {
  id: string;
  baseCurrency: string;
  targetCurrency: string;
  rate: number;
  source?: string | null;
  validFrom: Date;
  validUntil?: Date | null;
  createdAt: Date;
}
