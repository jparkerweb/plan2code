# Lunch Vote - Implementation Plan

**Created:** 2026-12-06
**Status:** Complete
**Confidence:** 91% (Requirements-clarity 23/25 · Feasibility-technical 22/25 · Integration-points 23/25 · Risk-assessment 23/25)

---

## 1. Executive Summary

A small lunch vote: people pick a place each morning and the page shows the winner at noon.

## 2. Requirements

### 2.1 Functional Requirements

- [ ] **FR-1:** A person casts one vote per day
- [ ] **FR-2:** The page lists the places to vote for
- [ ] **FR-3:** The winner shows at noon
- [ ] **FR-4:** A tie goes to the place that got its first vote earliest

### 2.2 Non-Functional Requirements

- [ ] **NFR-1:** The page loads in under a second
- [ ] **NFR-2:** Votes survive a server restart

### 2.3 Out of Scope

- Accounts: anyone on the office network can vote.
- A mobile app: the page works in a phone browser.

### 2.4 Testing Strategy

| Types | Phase Testing | Full Suite | Coverage |
|---|---|---|---|
| Unit | Targeted per phase | Offered at Finalize | The tally |

## 3. Tech Stack

| Category | Technology | Version | Justification |
|---|---|---|---|
| Server | Node.js | 22 | Already used |

## 4. Architecture

### 4.1 Pattern: one route and a file

A single route writes votes to a file; the page reads the tally.

### 4.3 Components

| Component | Where | Responsibility |
|---|---|---|
| `vote.js` (route) | `src/` | Takes a vote |
| Tally | `src/tally.js` | Counts votes and breaks ties |
| Page | `public/index.html` | Lists the places and shows the winner |

## 5. Implementation Phases

### Phase 1: Votes

**Goal:** Votes are taken and kept.

- [ ] **Task 1.1:** Add the vote route
- [ ] **Task 1.2:** Keep votes in a file
- [ ] **Task 1.3:** One vote per person per day

### Phase 2: The winner

**Goal:** The page shows the winner at noon.

- [ ] **Task 2.1:** Count the votes
- [ ] **Task 2.2:** Show the winner at noon

## 6. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Two votes from one person | Low | Medium | One vote per browser cookie per day |
| The vote file is corrupted by a crash | Medium | High | Write through a temp file and a rename |
| Noon passes with no votes | Medium | Low |  |

## 7. Success Criteria

- [ ] Ten people vote in one morning and no vote is lost
- [ ] The winner shows within a minute of noon

## 8. Open Questions

- Should the winner show before noon to a person who has voted?

## 9. Assumptions

- Everyone is on the office network
- The server runs all day
