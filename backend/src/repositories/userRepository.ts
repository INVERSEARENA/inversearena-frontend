import { UserModel, type UserDocument } from "../db/models/user.model";

export interface UserRepository {
  findById(id: string): Promise<UserDocument | null>;
  findByIdAndUpdate(
    id: string,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<UserDocument | null>;
}

export class MongoUserRepository implements UserRepository {
  async findById(id: string): Promise<UserDocument | null> {
    return UserModel.findById(id).lean() as Promise<UserDocument | null>;
  }

  async findByIdAndUpdate(
    id: string,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<UserDocument | null> {
    return UserModel.findByIdAndUpdate(id, update, options) as Promise<UserDocument | null>;
  }
}

export class InMemoryUserRepository implements UserRepository {
  constructor(private readonly users = new Map<string, UserDocument>()) {}

  async findById(id: string): Promise<UserDocument | null> {
    return this.users.get(id) ?? null;
  }

  async findByIdAndUpdate(
    id: string,
    update: Record<string, unknown>,
  ): Promise<UserDocument | null> {
    const current = this.users.get(id);
    if (!current) return null;
    const next = { ...current, ...(update.$set as object), ...(update as object) } as UserDocument;
    this.users.set(id, next);
    return next;
  }
}

export const userRepository: UserRepository = new MongoUserRepository();
