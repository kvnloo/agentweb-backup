import { substituteVariables, extractVariables, leadHasVariable, isSupportedVariable, canonicalVariableName } from '../utils/emailVariables';

const lead = { firstName: 'Ada', lastName: 'Lovelace', company: 'Analytical', title: 'CTO', email: 'ada@x.io', customFields: { region: 'West' } };

describe('first-name variable formats', () => {
  const formats = ['{{firstName}}', '{{firstname}}', '{{FirstName}}', '{{FIRSTNAME}}', '{{first_name}}', '{{First_Name}}', '{{first name}}', '{{First Name}}', '{{first-name}}', '{{ firstName }}', '{{ first name }}', '{{fname}}'];
  it.each(formats)('%s is substituted in subject/body/text', (tok) => {
    expect(substituteVariables(`Hi ${tok},`, lead)).toBe('Hi Ada,');
    expect(extractVariables(`Hi ${tok}`)).toEqual(['firstName']);
    expect(leadHasVariable(lead, tok.slice(2, -2))).toBe(true);
    expect(isSupportedVariable(tok.slice(2, -2))).toBe(true);
  });
  it('other standard fields accept loose formats', () => {
    expect(substituteVariables('{{last_name}} {{Company Name}} {{job title}} {{LastName}}', lead)).toBe('Lovelace Analytical CTO Lovelace');
  });
  it('custom fields, unknown tokens and unsubscribe placeholders behave as before', () => {
    expect(substituteVariables('{{customFields.region}} {{ customFields.region }} {{customFields.none}}|{{favoriteColor}}|{{unsubscribeUrl}}|{{unsubscribe_url}}', lead))
      .toBe('West West |{{favoriteColor}}|{{unsubscribeUrl}}|{{unsubscribe_url}}');
    expect(extractVariables('{{unsubscribe_url}} {{unsubscribeUrl}} {{first_name}} {{firstName}}')).toEqual(['firstName']);
  });
  it('missing first name is blank and reported missing', () => {
    expect(substituteVariables('Hi {{firstname}},', {})).toBe('Hi ,');
    expect(leadHasVariable({}, 'firstname')).toBe(false);
    expect(canonicalVariableName(' nickname ')).toBe('nickname');
  });
});
