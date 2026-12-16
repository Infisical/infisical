// The answers a signup gives while onboarding; a field left out is not an answer.
export type TOnboardingAnswers = {
  selectedProducts?: string[];
  isExploring?: boolean;
  launchDestination?: string;
  attributionSource?: string;
};

// What a signup said while onboarding. Answers arrive across separate requests, so each carries only what was given.
export const OnboardingAnswers = {
  // Null when nothing was answered. An empty product list means the person is just exploring.
  from({
    selectedProducts,
    launchDestination,
    attributionSource
  }: {
    selectedProducts?: string[];
    launchDestination?: string;
    attributionSource?: string;
  }): TOnboardingAnswers | null {
    const answers: TOnboardingAnswers = {};
    if (selectedProducts) {
      answers.selectedProducts = selectedProducts;
      answers.isExploring = selectedProducts.length === 0;
    }
    if (launchDestination) answers.launchDestination = launchDestination;
    if (attributionSource) answers.attributionSource = attributionSource;
    return Object.keys(answers).length ? answers : null;
  }
};
