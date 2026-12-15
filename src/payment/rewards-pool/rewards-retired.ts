import { GoneException } from "@nestjs/common"

// The rewards pool (injection, buyback, order rewards, airdrops, claims) is retired.
// Tables and history are kept read-only; every write path answers with this.
export function rewardsRetired(): GoneException {
    return new GoneException("Rewards are retired")
}
